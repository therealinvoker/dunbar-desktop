import Foundation
import FoundationModels

// Minimal native family/birthday extractor built on Apple's on-device
// FoundationModels framework with guided generation (@Generable schema).
//
// Modes:
//   fm-extractor --availability            -> prints availability JSON to stdout, exits
//   fm-extractor --jsonl < input.jsonl     -> each stdin line {"id","text"} -> one JSON line out
//   echo "text" | fm-extractor             -> single extraction JSON to stdout
//   fm-extractor --text "..."              -> single extraction JSON to stdout
//
// Design notes:
//   * stdout is a clean JSON protocol; all logs/timings go to stderr.
//   * one message-chunk in -> one JSON out. Generation errors (safety refusals,
//     context overflow, etc.) are caught per-chunk and emitted as {"ok":false,...}
//     rather than crashing the whole run.
//   * a fresh LanguageModelSession is created per chunk so transcript context does
//     not accumulate across independent messages.

func err(_ s: String) { FileHandle.standardError.write((s + "\n").data(using: .utf8)!) }

// MARK: - Guided-generation schema

@Generable
struct Family: Equatable {
    @Guide(description: "The family member's given name, copied EXACTLY as it appears in the message. Empty string if no name is stated.")
    var name: String

    @Guide(description: "Relationship to the message author, one word: wife, husband, partner, son, daughter, child, mom, dad, brother, sister, etc.")
    var relationship: String

    @Guide(description: "This person's birthday if stated in the message, e.g. 'March 3'. Null if not mentioned.")
    var birthday: String?
}

@Generable
struct Birthday: Equatable {
    @Guide(description: "Whose birthday it is: a name if given, otherwise a relationship word like 'mom', or 'them' for the message author's own birthday.")
    var person: String

    @Guide(description: "The birthday date as stated, e.g. 'March 3' or 'August 22'.")
    var date: String
}

@Generable
struct Extraction {
    @Guide(description: "Family members explicitly mentioned in the message.")
    var family: [Family]

    @Guide(description: "Birthdays explicitly mentioned in the message.")
    var birthdays: [Birthday]
}

// MARK: - Plain Codable mirror for stable JSON output

struct FamilyOut: Codable { var name: String; var relationship: String; var birthday: String? }
struct BirthdayOut: Codable { var person: String; var date: String }
struct ExtractionOut: Codable { var family: [FamilyOut]; var birthdays: [BirthdayOut] }

func toOut(_ e: Extraction) -> ExtractionOut {
    ExtractionOut(
        family: e.family.map { FamilyOut(name: $0.name, relationship: $0.relationship, birthday: $0.birthday) },
        birthdays: e.birthdays.map { BirthdayOut(person: $0.person, date: $0.date) }
    )
}

let instructions = """
You extract family members and birthdays from a SINGLE chat message.
Rules:
- Only extract facts explicitly stated in this message. Never invent names, relationships, or dates.
- Copy names EXACTLY as written in the message. If a relationship is mentioned with no name, use an empty name.
- If nothing relevant is present, return empty arrays.
Example — message: "my wife Sarah's birthday is March 3rd, and our son Leo just turned 2"
family = [{name:"Sarah", relationship:"wife", birthday:"March 3"}, {name:"Leo", relationship:"son", birthday:null}]
birthdays = [{person:"Sarah", date:"March 3"}]
"""

func encodeJSONLine<T: Encodable>(_ value: T) -> String {
    let enc = JSONEncoder()
    enc.outputFormatting = [.withoutEscapingSlashes]
    guard let data = try? enc.encode(value), let s = String(data: data, encoding: .utf8) else {
        return "{}"
    }
    return s
}

// MARK: - Availability

struct AvailabilityOut: Codable {
    var available: Bool
    var reason: String?
    var detail: String?
    var enableSteps: String?
}

func availabilityOut() -> AvailabilityOut {
    let model = SystemLanguageModel.default
    switch model.availability {
    case .available:
        return AvailabilityOut(available: true, reason: nil, detail: "Model ready for on-device inference.", enableSteps: nil)
    case .unavailable(let reason):
        let steps = "Enable in System Settings ▸ Apple Intelligence & Siri (turn on Apple Intelligence). Ensure the device is eligible, signed into iCloud, and has finished downloading the model (needs power/network for initial download)."
        switch reason {
        case .deviceNotEligible:
            return AvailabilityOut(available: false, reason: "deviceNotEligible",
                detail: "This device does not support Apple Intelligence.", enableSteps: steps)
        case .appleIntelligenceNotEnabled:
            return AvailabilityOut(available: false, reason: "appleIntelligenceNotEnabled",
                detail: "Apple Intelligence is not turned on for this device/account.", enableSteps: steps)
        case .modelNotReady:
            return AvailabilityOut(available: false, reason: "modelNotReady",
                detail: "The on-device model is still downloading or preparing.", enableSteps: steps)
        @unknown default:
            return AvailabilityOut(available: false, reason: "unknown",
                detail: "Unknown unavailable reason.", enableSteps: steps)
        }
    }
}

// MARK: - Per-chunk extraction

struct ResultLine: Codable {
    var id: String
    var ok: Bool
    var extraction: ExtractionOut?
    var error: String?
    var ms: Double?
}

@available(macOS 26.0, *)
func extractOne(text: String) async throws -> Extraction {
    // Fresh session per chunk so context does not accumulate.
    let session = LanguageModelSession(instructions: instructions)
    let options = GenerationOptions(temperature: 0.0)
    let prompt = "Message:\n\(text)"
    let response = try await session.respond(to: prompt, generating: Extraction.self, options: options)
    return response.content
}

// MARK: - Arg parsing

func parseArgs() -> (availability: Bool, jsonl: Bool, text: String?) {
    var availability = false
    var jsonl = false
    var text: String?
    var it = CommandLine.arguments.dropFirst().makeIterator()
    while let a = it.next() {
        switch a {
        case "--availability": availability = true
        case "--jsonl": jsonl = true
        case "--text": text = it.next()
        default: break
        }
    }
    return (availability, jsonl, text)
}

struct InputLine: Codable { var id: String; var text: String }

@main
struct Main {
    static func main() async {
        let (availability, jsonl, argText) = parseArgs()

        // Availability is always safe to query.
        let avail = availabilityOut()
        if availability {
            print(encodeJSONLine(avail))
            return
        }

        if !avail.available {
            err("[fm] model unavailable: \(avail.reason ?? "unknown") — \(avail.detail ?? "")")
            // Emit a machine-readable marker on stdout and exit non-zero so the
            // orchestrator can fall back to MLX cleanly.
            print(encodeJSONLine(avail))
            exit(3)
        }

        if jsonl {
            err("[fm] model available; processing JSONL from stdin")
            var processed = 0
            var okCount = 0
            let runStart = Date()
            while let line = readLine(strippingNewline: true) {
                let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
                if trimmed.isEmpty { continue }
                guard let data = trimmed.data(using: .utf8),
                      let input = try? JSONDecoder().decode(InputLine.self, from: data) else {
                    err("[fm] skipping unparseable input line")
                    continue
                }
                processed += 1
                let t0 = Date()
                do {
                    let extraction = try await extractOne(text: input.text)
                    let ms = Date().timeIntervalSince(t0) * 1000
                    okCount += 1
                    let out = ResultLine(id: input.id, ok: true, extraction: toOut(extraction), error: nil, ms: ms)
                    print(encodeJSONLine(out))
                } catch {
                    let ms = Date().timeIntervalSince(t0) * 1000
                    err("[fm] chunk \(input.id) failed: \(error)")
                    let out = ResultLine(id: input.id, ok: false, extraction: nil, error: "\(error)", ms: ms)
                    print(encodeJSONLine(out))
                }
                if processed % 25 == 0 {
                    err("[fm] processed \(processed) (ok=\(okCount)) in \(String(format: "%.1f", Date().timeIntervalSince(runStart)))s")
                }
                fflush(stdout)
            }
            err("[fm] done: \(processed) chunks, \(okCount) ok, \(String(format: "%.1f", Date().timeIntervalSince(runStart)))s total")
            return
        }

        // Single-text mode.
        let text: String
        if let argText { text = argText }
        else {
            let data = FileHandle.standardInput.readDataToEndOfFile()
            text = String(data: data, encoding: .utf8) ?? ""
        }
        if text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            err("error: no input text (use --text, stdin, or --jsonl)")
            exit(2)
        }
        do {
            let extraction = try await extractOne(text: text)
            print(encodeJSONLine(toOut(extraction)))
        } catch {
            err("error: \(error)")
            exit(1)
        }
    }
}
