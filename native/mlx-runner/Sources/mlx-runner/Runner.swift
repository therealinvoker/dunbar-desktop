import Foundation
import MLXLLM
import MLXLMCommon

// Minimal MLX family/birthday extractor — the bundled runtime for the 'mlx' provider. It mirrors the
// Apple FM `fm-extractor`: one message-chunk in, one JSON line out, so lib/modelProviders/jsonlStream
// can drive both identically.
//
// Modes:
//   mlx-runner --model <dir> --jsonl        -> each stdin line {"id","text"} -> one JSON line out
//   mlx-runner --model <dir> --text "..."   -> single extraction JSON to stdout
//
// Design (matches run_mlx.py, the validated spike):
//   * loads the local MLX model directory ONCE (no network — weights are pre-downloaded).
//   * same system + few-shot prompt asking for strict JSON.
//   * tolerant JSON extraction (brace-match) then re-emitted in the guard-expected shape.
//   * stdout is a clean JSON protocol; all logs/timings go to stderr.

func err(_ s: String) { FileHandle.standardError.write((s + "\n").data(using: .utf8)!) }

// MARK: - Prompt (behaviorally identical to run_mlx.py / the BYO provider)

let systemPrompt = """
You extract family information from a short chat message. Return ONLY JSON with this exact shape: \
{"family":[{"name":str,"relationship":str,"birthday":str|null}],"birthdays":[{"person":str,"date":str}]}. \
relationship is like wife, husband, son, daughter, mom, dad, brother, sister. Copy names EXACTLY as \
written. Only include a relationship when the message TEXT explicitly states it ('my wife Paola', \
'her brother Sam', 'Joyce, my mom'); NEVER infer one from a birthday wish, an event/party mention, \
or the mere presence of a name ('Happy Birthday, James' does NOT make James a husband) — leave \
relationship empty if none is stated. A first-person possessive ('my wife') is a relative of the \
SENDER of the message; a second-person possessive ('your daughter') is the RECIPIENT's; a \
third-person possessive ('Anna's husband') is that named person's. Extract the relationship exactly \
as stated. Put a birthday \
in 'birthdays' (and on the family member if known). Use a date string like 'March 3'. Extract ONLY \
what is stated; never invent names or dates. If nothing relevant, use empty arrays. No prose, no \
markdown, JSON only.
"""
let fewshotIn = "my wife Sarah's birthday is March 3rd, and our son Leo just turned 2"
let fewshotOut = "{\"family\":[{\"name\":\"Sarah\",\"relationship\":\"wife\",\"birthday\":\"March 3\"},{\"name\":\"Leo\",\"relationship\":\"son\",\"birthday\":null}],\"birthdays\":[{\"person\":\"Sarah\",\"date\":\"March 3\"}]}"

/// Speaker-context preamble so the model attributes first-person possessives to the real sender.
/// `fromMe == true` means the USER (this app's owner) sent the message; nil = unknown → omitted.
func speakerPreamble(_ fromMe: Bool?) -> String {
    guard let fromMe else { return "" }
    let sender = fromMe ? "the user (this app's owner)" : "the contact (the other person)"
    let recipient = fromMe ? "the contact (the other person)" : "the user (this app's owner)"
    return "This message was sent BY \(sender) TO \(recipient). "
        + "First-person mentions like \"my wife\" describe \(sender)'s own relatives.\n"
}

/// Account-owner preamble so the model knows WHO the user is and never labels the owner as a
/// contact's relative when a friend addresses them by name ("Happy birthday Ryan…" where Ryan is the
/// user). Empty when no owner name was supplied.
func ownerPreamble(_ owner: String?) -> String {
    guard let owner, !owner.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return "" }
    return "The account owner (the user) is \"\(owner)\". A message addressed TO \(owner) (a vocative "
        + "or second-person \"you\") is talking to the user, not describing a relative — NEVER output "
        + "a relationship whose subject is \(owner) (the user).\n"
}

func buildPrompt(_ text: String, fromMe: Bool?, owner: String?) -> String {
    "\(systemPrompt)\n\nExample message:\n\(fewshotIn)\nJSON:\n\(fewshotOut)\n\n\(ownerPreamble(owner))\(speakerPreamble(fromMe))Message:\n\(text)\nJSON:\n"
}

// MARK: - TEXT-BACK info-response prompt (`--info-jsonl`)

let infoSystemPrompt = """
You read a person's SHORT chat reply and extract only the specific contact details they were asked \
for. You are given the reply and the LIST of requested fields. Return ONLY JSON with this exact \
shape: {"email":str|null,"phone":str|null,"mailing_address":str|null,"birthday":str|null}. For each \
requested field, extract the value the reply CLEARLY states; otherwise use null. NEVER guess or \
invent a value. email: a single email address. phone: the number as digits (keep a leading + and \
country code if present). mailing_address: the full postal address exactly as written. birthday: the \
date as stated, e.g. 'March 14' or '3/14/1990'; null unless BOTH a month and a day are stated. Only \
populate fields that were requested; leave the others null. No prose, no markdown, JSON only.
"""
let infoFewshotIn = "Sure — new place is 88 Oak Ave, Denver CO 80203 and you can reach me at sam@work.com"
let infoFewshotOut = "{\"email\":\"sam@work.com\",\"phone\":null,\"mailing_address\":\"88 Oak Ave, Denver CO 80203\",\"birthday\":null}"

func buildInfoPrompt(_ text: String, fields: [String]) -> String {
    let requested = fields.isEmpty ? "email, phone, mailing_address, birthday" : fields.joined(separator: ", ")
    return "\(infoSystemPrompt)\n\nExample — requested fields: mailing_address, email, phone\nReply:\n\(infoFewshotIn)\nJSON:\n\(infoFewshotOut)\n\nRequested fields: \(requested)\nReply:\n\(text)\nJSON:\n"
}

// MARK: - Output structs (stable JSON protocol)

struct FamilyOut: Codable { var name: String; var relationship: String; var birthday: String? }
struct BirthdayOut: Codable { var person: String; var date: String }
struct ExtractionOut: Codable { var family: [FamilyOut]; var birthdays: [BirthdayOut] }
struct ResultLine: Codable { var id: String; var ok: Bool; var extraction: ExtractionOut?; var error: String?; var ms: Double? }
// `is_from_me` is OPTIONAL (older callers omit it) — 1 = sent BY the user, 0 = sent by the contact.
struct InputLine: Codable { var id: String; var text: String; var is_from_me: Int? }

// TEXT-BACK info-response protocol: {id, text, fields} in → {id, ok, info} out.
struct InfoOut: Codable { var email: String?; var phone: String?; var mailing_address: String?; var birthday: String? }
struct InfoResultLine: Codable { var id: String; var ok: Bool; var info: InfoOut?; var error: String?; var ms: Double? }
struct InfoInputLine: Codable { var id: String; var text: String; var fields: [String]? }

func fromMeFlag(_ v: Int?) -> Bool? {
    guard let v else { return nil }
    return v != 0
}

func encodeJSONLine<T: Encodable>(_ value: T) -> String {
    let enc = JSONEncoder()
    enc.outputFormatting = [.withoutEscapingSlashes]
    guard let data = try? enc.encode(value), let s = String(data: data, encoding: .utf8) else { return "{}" }
    return s
}

// MARK: - Tolerant JSON extraction (mirrors run_mlx.py extract_json)

func extractExtraction(from raw: String) -> ExtractionOut? {
    var t = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    // strip ``` fences
    if t.hasPrefix("```") {
        t = t.replacingOccurrences(of: "```json", with: "").replacingOccurrences(of: "```", with: "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }
    guard let start = t.firstIndex(of: "{") else { return nil }
    var depth = 0
    var end: String.Index?
    var i = start
    while i < t.endIndex {
        let c = t[i]
        if c == "{" { depth += 1 } else if c == "}" {
            depth -= 1
            if depth == 0 { end = i; break }
        }
        i = t.index(after: i)
    }
    guard let e = end else { return nil }
    let frag = String(t[start...e])
    guard let data = frag.data(using: .utf8),
          let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }

    let famRaw = obj["family"] as? [[String: Any]] ?? []
    let bdRaw = obj["birthdays"] as? [[String: Any]] ?? []
    let family = famRaw.map { f in
        FamilyOut(
            name: (f["name"] as? String) ?? "",
            relationship: (f["relationship"] as? String) ?? "",
            birthday: f["birthday"] as? String
        )
    }
    let birthdays = bdRaw.map { b in
        BirthdayOut(person: (b["person"] as? String) ?? "", date: (b["date"] as? String) ?? "")
    }
    return ExtractionOut(family: family, birthdays: birthdays)
}

/// Tolerant JSON extraction for the info-response mode → {email,phone,mailing_address,birthday}.
func extractInfo(from raw: String) -> InfoOut? {
    var t = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    if t.hasPrefix("```") {
        t = t.replacingOccurrences(of: "```json", with: "").replacingOccurrences(of: "```", with: "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }
    guard let start = t.firstIndex(of: "{") else { return nil }
    var depth = 0
    var end: String.Index?
    var i = start
    while i < t.endIndex {
        let c = t[i]
        if c == "{" { depth += 1 } else if c == "}" {
            depth -= 1
            if depth == 0 { end = i; break }
        }
        i = t.index(after: i)
    }
    guard let e = end else { return nil }
    let frag = String(t[start...e])
    guard let data = frag.data(using: .utf8),
          let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
    func str(_ key: String) -> String? {
        guard let v = obj[key] as? String else { return nil }
        let trimmed = v.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }
    return InfoOut(email: str("email"), phone: str("phone"), mailing_address: str("mailing_address"), birthday: str("birthday"))
}

// MARK: - Arg parsing

func parseArgs() -> (model: String?, jsonl: Bool, infoJsonl: Bool, text: String?, owner: String?) {
    var model: String?
    var jsonl = false
    var infoJsonl = false
    var text: String?
    var owner: String?
    var it = CommandLine.arguments.dropFirst().makeIterator()
    while let a = it.next() {
        switch a {
        case "--model": model = it.next()
        case "--jsonl": jsonl = true
        case "--info-jsonl": infoJsonl = true
        case "--text": text = it.next()
        case "--owner": owner = it.next()
        default: break
        }
    }
    return (model, jsonl, infoJsonl, text, owner)
}

// MARK: - Main

@main
struct Main {
    static func main() async {
        let (modelPath, jsonl, infoJsonl, argText, owner) = parseArgs()
        guard let modelPath, !modelPath.isEmpty else {
            err("error: --model <dir> is required")
            exit(2)
        }

        err("[mlx] loading model from \(modelPath)")
        let t0 = Date()
        let container: ModelContainer
        do {
            container = try await LLMModelFactory.shared.loadContainer(
                configuration: ModelConfiguration(directory: URL(fileURLWithPath: modelPath))
            )
        } catch {
            err("error: failed to load model at \(modelPath): \(error)")
            exit(1)
        }
        err("[mlx] loaded model in \(String(format: "%.1f", Date().timeIntervalSince(t0)))s")

        let params = GenerateParameters(temperature: 0.0)

        func extractOne(_ text: String, fromMe: Bool?) async -> (ExtractionOut?, Double, Double) {
            let c0 = Date()
            do {
                let result = try await container.perform { context in
                    let input = try await context.processor.prepare(
                        input: UserInput(messages: [
                            ["role": "system", "content": systemPrompt],
                            ["role": "user", "content": buildPrompt(text, fromMe: fromMe, owner: owner)],
                        ])
                    )
                    return try MLXLMCommon.generate(
                        input: input, parameters: params, context: context
                    ) { tokens in tokens.count >= 256 ? .stop : .more }
                }
                let ms = Date().timeIntervalSince(c0) * 1000
                return (extractExtraction(from: result.output), ms, result.tokensPerSecond)
            } catch {
                err("[mlx] generate failed: \(error)")
                return (nil, Date().timeIntervalSince(c0) * 1000, 0)
            }
        }

        func extractInfoOne(_ text: String, fields: [String]) async -> (InfoOut?, Double) {
            let c0 = Date()
            do {
                let result = try await container.perform { context in
                    let input = try await context.processor.prepare(
                        input: UserInput(messages: [
                            ["role": "system", "content": infoSystemPrompt],
                            ["role": "user", "content": buildInfoPrompt(text, fields: fields)],
                        ])
                    )
                    return try MLXLMCommon.generate(
                        input: input, parameters: params, context: context
                    ) { tokens in tokens.count >= 256 ? .stop : .more }
                }
                let ms = Date().timeIntervalSince(c0) * 1000
                return (extractInfo(from: result.output), ms)
            } catch {
                err("[mlx] info generate failed: \(error)")
                return (nil, Date().timeIntervalSince(c0) * 1000)
            }
        }

        if infoJsonl {
            err("[mlx] processing INFO JSONL from stdin")
            while let line = readLine(strippingNewline: true) {
                let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
                if trimmed.isEmpty { continue }
                guard let data = trimmed.data(using: .utf8),
                      let input = try? JSONDecoder().decode(InfoInputLine.self, from: data) else {
                    err("[mlx] skipping unparseable info input line")
                    continue
                }
                let (info, ms) = await extractInfoOne(input.text, fields: input.fields ?? [])
                let out = info != nil
                    ? InfoResultLine(id: input.id, ok: true, info: info, error: nil, ms: ms)
                    : InfoResultLine(id: input.id, ok: false, info: nil, error: "unparseable", ms: ms)
                print(encodeJSONLine(out))
                fflush(stdout)
            }
            return
        }

        if jsonl {
            err("[mlx] processing JSONL from stdin")
            var processed = 0
            let runStart = Date()
            while let line = readLine(strippingNewline: true) {
                let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
                if trimmed.isEmpty { continue }
                guard let data = trimmed.data(using: .utf8),
                      let input = try? JSONDecoder().decode(InputLine.self, from: data) else {
                    err("[mlx] skipping unparseable input line")
                    continue
                }
                processed += 1
                let (extraction, ms, _) = await extractOne(input.text, fromMe: fromMeFlag(input.is_from_me))
                let out = extraction != nil
                    ? ResultLine(id: input.id, ok: true, extraction: extraction, error: nil, ms: ms)
                    : ResultLine(id: input.id, ok: false, extraction: nil, error: "unparseable", ms: ms)
                print(encodeJSONLine(out))
                fflush(stdout)
            }
            err("[mlx] done: \(processed) chunks in \(String(format: "%.1f", Date().timeIntervalSince(runStart)))s")
            return
        }

        // Single-text mode (smoke test).
        let text = argText ?? String(data: FileHandle.standardInput.readDataToEndOfFile(), encoding: .utf8) ?? ""
        if text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            err("error: no input text (use --text or --jsonl)")
            exit(2)
        }
        // Single-text smoke mode: sender unknown → neutral prompt (no attribution preamble).
        let (extraction, ms, tps) = await extractOne(text, fromMe: nil)
        err("[mlx] \(String(format: "%.1f", tps)) tok/s")
        let out = extraction != nil
            ? ResultLine(id: "0", ok: true, extraction: extraction, error: nil, ms: ms)
            : ResultLine(id: "0", ok: false, extraction: nil, error: "unparseable", ms: ms)
        print(encodeJSONLine(out))
    }
}
