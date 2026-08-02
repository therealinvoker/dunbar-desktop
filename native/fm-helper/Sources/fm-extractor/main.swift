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

    @Guide(description: "The relationship ONLY if the message TEXT explicitly states it (e.g. 'my wife Paola', 'her brother Sam', 'Joyce, my mom'), one word: wife, husband, spouse, son, daughter, child, mom, dad, brother, sister, etc. NEVER infer a relationship from a birthday wish, an event/party mention, or the mere presence of a name — 'Happy Birthday, James' does NOT make James a husband. If no relationship word is stated, leave this empty. For a first-person possessive ('my wife') this is the relationship to the SENDER of the message.")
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

// MARK: - TEXT-BACK info-response schema (`--info-jsonl`)
// Extracts the four requestable info fields from a friend's freeform reply to a Dunbar info request.
// Each field is optional (null when not clearly stated). birthday is a plain date string so the JS
// re-validators (lib/infoAnswerExtract validateModel*) can ground it exactly like a website answer.

@Generable
struct InfoAnswer {
    @Guide(description: "The person's email address if the reply CLEARLY states it, else null. Never guess.")
    var email: String?

    @Guide(description: "The person's phone number if the reply CLEARLY states it (digits; keep a leading + and country code if present), else null. Never guess.")
    var phone: String?

    @Guide(description: "The full mailing/postal address if the reply CLEARLY states it (street, unit, city, state, ZIP exactly as written), else null. Never guess.")
    var mailingAddress: String?

    @Guide(description: "The person's birthday DATE if the reply CLEARLY states it, e.g. 'March 14' or '3/14/1990'. Null unless BOTH a month and a day are stated. Never guess.")
    var birthday: String?
}

// Plain Codable mirror; note the snake_case `mailing_address` key the JS re-validators expect.
struct InfoOut: Codable {
    var email: String?
    var phone: String?
    var mailing_address: String?
    var birthday: String?
}

func toInfoOut(_ a: InfoAnswer) -> InfoOut {
    InfoOut(email: a.email, phone: a.phone, mailing_address: a.mailingAddress, birthday: a.birthday)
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
Each message is prefixed with who SENT it and who it was sent TO.
Rules:
- Only extract facts explicitly stated in this message. Never invent names, relationships, or dates.
- Copy names EXACTLY as written in the message. If a relationship is mentioned with no name, use an empty name.
- Whose relative is it? A first-person possessive ("my wife", "our son") refers to a relative of the
  SENDER of the message. A second-person possessive ("your daughter") refers to a relative of the
  RECIPIENT. A third-person possessive ("Anna's husband") refers to that named person's relative.
  Extract the relationship exactly as stated; do not reassign it to someone else.
- If nothing relevant is present, return empty arrays.
Example — message sent BY the contact: "my wife Sarah's birthday is March 3rd, and our son Leo just turned 2"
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

// One text-back reply in ({id, text, fields}) and one info-guess line out ({id, ok, info}).
struct InfoInputLine: Codable { var id: String; var text: String; var fields: [String]? }
struct InfoResultLine: Codable {
    var id: String
    var ok: Bool
    var info: InfoOut?
    var error: String?
    var ms: Double?
}

/// Build the speaker-context preamble so the model attributes first-person possessives to the actual
/// sender. `fromMe == true` means the USER (this app's owner) sent the message; nil = unknown → we
/// omit the preamble and fall back to the neutral prompt.
func speakerPreamble(fromMe: Bool?) -> String {
    guard let fromMe else { return "" }
    let sender = fromMe ? "the user (this app's owner)" : "the contact (the other person)"
    let recipient = fromMe ? "the contact (the other person)" : "the user (this app's owner)"
    return "This message was sent BY \(sender) TO \(recipient). "
        + "First-person mentions like \"my wife\" therefore describe \(sender)'s own relatives.\n"
}

/// Account-owner preamble so the model knows WHO the user is and never labels the owner as a
/// contact's relative when a friend addresses them by name (e.g. "Happy birthday Ryan…" where Ryan
/// is the user). Empty when no owner name was supplied.
func ownerPreamble(_ owner: String?) -> String {
    guard let owner, !owner.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return "" }
    return "The account owner (the user) is \"\(owner)\". A message addressed TO \(owner) (a vocative "
        + "or second-person \"you\") is talking to the user, not describing a relative — NEVER output "
        + "a relationship whose subject is \(owner) (the user).\n"
}

@available(macOS 26.0, *)
func extractOne(text: String, fromMe: Bool?, owner: String?) async throws -> Extraction {
    // Fresh session per chunk so context does not accumulate.
    let session = LanguageModelSession(instructions: instructions)
    let options = GenerationOptions(temperature: 0.0)
    let prompt = "\(ownerPreamble(owner))\(speakerPreamble(fromMe: fromMe))Message:\n\(text)"
    let response = try await session.respond(to: prompt, generating: Extraction.self, options: options)
    return response.content
}

let infoInstructions = """
You read a person's SHORT chat reply and extract only the specific contact details they were asked for.
You are given the reply and the LIST of requested fields.
Rules:
- Extract a field ONLY if the reply CLEARLY states it; otherwise leave it null. Never guess or invent a value to fill a field.
- email: a single email address. phone: the phone number (digits; keep a leading + and country code if present).
- mailingAddress: the full postal address exactly as written. birthday: the date as stated (e.g. "March 14"); null unless BOTH a month and a day are stated.
- Only populate fields that were requested; leave the others null.
Example — requested fields: mailing_address, email, phone
Reply: Sure — new place is 88 Oak Ave, Denver CO 80203 and you can reach me at sam@work.com
-> mailingAddress = "88 Oak Ave, Denver CO 80203", email = "sam@work.com", phone = null, birthday = null
"""

@available(macOS 26.0, *)
func extractInfoOne(text: String, fields: [String]) async throws -> InfoAnswer {
    // Fresh session per reply so context does not accumulate.
    let session = LanguageModelSession(instructions: infoInstructions)
    let options = GenerationOptions(temperature: 0.0)
    let requested = fields.isEmpty ? "email, phone, mailing_address, birthday" : fields.joined(separator: ", ")
    let prompt = "Requested fields: \(requested)\nReply:\n\(text)"
    let response = try await session.respond(to: prompt, generating: InfoAnswer.self, options: options)
    return response.content
}

// MARK: - Arg parsing

func parseArgs() -> (availability: Bool, jsonl: Bool, infoJsonl: Bool, text: String?, owner: String?) {
    var availability = false
    var jsonl = false
    var infoJsonl = false
    var text: String?
    var owner: String?
    var it = CommandLine.arguments.dropFirst().makeIterator()
    while let a = it.next() {
        switch a {
        case "--availability": availability = true
        case "--jsonl": jsonl = true
        case "--info-jsonl": infoJsonl = true
        case "--text": text = it.next()
        case "--owner": owner = it.next()
        default: break
        }
    }
    return (availability, jsonl, infoJsonl, text, owner)
}

// `is_from_me` is OPTIONAL (older callers omit it) — 1 = sent BY the user, 0 = sent by the contact.
struct InputLine: Codable { var id: String; var text: String; var is_from_me: Int? }

func fromMeFlag(_ v: Int?) -> Bool? {
    guard let v else { return nil }
    return v != 0
}

@main
struct Main {
    static func main() async {
        let (availability, jsonl, infoJsonl, argText, owner) = parseArgs()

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
                    let extraction = try await extractOne(text: input.text, fromMe: fromMeFlag(input.is_from_me), owner: owner)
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

        if infoJsonl {
            err("[fm] model available; processing INFO JSONL from stdin")
            while let line = readLine(strippingNewline: true) {
                let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
                if trimmed.isEmpty { continue }
                guard let data = trimmed.data(using: .utf8),
                      let input = try? JSONDecoder().decode(InfoInputLine.self, from: data) else {
                    err("[fm] skipping unparseable info input line")
                    continue
                }
                let t0 = Date()
                do {
                    let info = try await extractInfoOne(text: input.text, fields: input.fields ?? [])
                    let ms = Date().timeIntervalSince(t0) * 1000
                    let out = InfoResultLine(id: input.id, ok: true, info: toInfoOut(info), error: nil, ms: ms)
                    print(encodeJSONLine(out))
                } catch {
                    let ms = Date().timeIntervalSince(t0) * 1000
                    err("[fm] info chunk \(input.id) failed: \(error)")
                    let out = InfoResultLine(id: input.id, ok: false, info: nil, error: "\(error)", ms: ms)
                    print(encodeJSONLine(out))
                }
                fflush(stdout)
            }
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
            // Single-text smoke mode: sender is unknown → neutral prompt (no attribution preamble).
            let extraction = try await extractOne(text: text, fromMe: nil, owner: owner)
            print(encodeJSONLine(toOut(extraction)))
        } catch {
            err("error: \(error)")
            exit(1)
        }
    }
}
