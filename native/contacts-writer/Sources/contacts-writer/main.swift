import Contacts
import Foundation

// TCC responsibility disclaim (DEV prompt fix). Private libSystem symbol used by many Apple tools to
// make a spawned process its OWN TCC "responsibility root" instead of inheriting the launcher's.
@_silgen_name("responsibility_spawnattrs_setdisclaim")
func responsibility_spawnattrs_setdisclaim(_ attr: UnsafeMutablePointer<posix_spawnattr_t?>, _ disclaim: Int32) -> Int32

// WHY (dev root cause): macOS TCC attributes a Contacts request to the process tree's RESPONSIBLE
// process — by default the app that started the tree. In `npm start` dev, Electron is launched as a
// child of the terminal/IDE (`electron .`), so it inherits THAT app's TCC responsibility; the request
// is attributed to the terminal/IDE (often lacking a Contacts usage string, or already denied) and
// `CNContactStore.requestAccess` returns `.denied` INSTANTLY with no prompt (CNErrorDomain code 100).
// Re-signing Electron's Info.plist/entitlements therefore has no effect — Electron isn't the root.
//
// Fix: when told to (DUNBAR_CW_DISCLAIM=1, set by lib/contactsWrite.js in DEV only), re-exec ourselves
// disclaiming responsibility so THIS binary becomes its own root. Then TCC attributes the request to the
// helper's own stable code identity (com.dunbar.desktop.contacts-writer) — which carries the bound
// NSContactsUsageDescription + addressbook entitlement — and the prompt appears. The PACKAGED app does
// NOT set the env var, so the helper keeps inheriting Dunbar.app (the correct, already-working root).
func disclaimResponsibilityIfRequested() {
    let env = ProcessInfo.processInfo.environment
    guard env["DUNBAR_CW_DISCLAIM"] == "1", env["DUNBAR_CW_DISCLAIMED"] != "1" else { return }

    var attr: posix_spawnattr_t?
    guard posix_spawnattr_init(&attr) == 0 else { return }
    defer { posix_spawnattr_destroy(&attr) }
    _ = responsibility_spawnattrs_setdisclaim(&attr, 1)
    // POSIX_SPAWN_SETEXEC: replace the current process image (like exec) — same pid, fds preserved.
    posix_spawnattr_setflags(&attr, Int16(POSIX_SPAWN_SETEXEC))

    let argv: [UnsafeMutablePointer<CChar>?] = CommandLine.arguments.map { strdup($0) } + [nil]
    var envDict = env
    envDict["DUNBAR_CW_DISCLAIMED"] = "1" // loop guard: the re-exec'd copy won't disclaim again
    let envp: [UnsafeMutablePointer<CChar>?] = envDict.map { strdup("\($0.key)=\($0.value)") } + [nil]

    let path = CommandLine.arguments[0]
    var pid: pid_t = 0
    _ = argv.withUnsafeBufferPointer { argvBuf in
        envp.withUnsafeBufferPointer { envpBuf in
            posix_spawn(&pid, path, nil, &attr,
                        UnsafeMutablePointer(mutating: argvBuf.baseAddress),
                        UnsafeMutablePointer(mutating: envpBuf.baseAddress))
        }
    }
    // With SETEXEC, success never returns. If we reach here the re-exec failed — continue best-effort
    // (no disclaim) rather than aborting, so auth-status/write still function.
}

// Native Contacts WRITE helper for Dunbar (Phase B step 1).
//
// The desktop reads AddressBook by opening its SQLite file read-only; that can never write. Writes
// must go through Apple's Contacts.framework. This tiny CLI is spawned by the Electron main process
// (lib/contactsWrite.js) and speaks a clean one-JSON-line-on-stdout protocol (all logs to stderr).
//
// Commands:
//   contacts-writer auth-status        -> {"status":"authorized|denied|restricted|notDetermined"}
//   contacts-writer request-access     -> requests access, then prints the resulting status
//   contacts-writer write   < json     -> reads {contactId,name?,phone?,email?,address?} from stdin, applies
//                                         ONLY the provided fields to the card matched by identifier,
//                                         and prints {"ok":true,"updated":[...]} or {"ok":false,...}.
//
// SAFETY GUARANTEES (mirrored on the Node side, enforced here):
//   * NEVER deletes a card (no CNSaveRequest.delete) and NEVER empties a field/value set.
//   * Multi-value phone/email: updates the SPECIFIC labeled value that currently holds the caller's
//     `previous` value, else INSERTS a new labeled value — the rest of the set is left untouched.
//     The whole set is never replaced.
//   * All-or-nothing per card: one CNSaveRequest per invocation, so a partial write can't land.
//   * Only fields the caller supplied are touched.

func err(_ s: String) { FileHandle.standardError.write((s + "\n").data(using: .utf8)!) }

func emit(_ obj: [String: Any]) {
    // stdout is the JSON protocol; keep it to a single line so the Node side reads it deterministically.
    if let data = try? JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys]),
       let s = String(data: data, encoding: .utf8) {
        print(s)
    } else {
        print("{\"ok\":false,\"error\":\"failed to encode result\",\"code\":\"internal\"}")
    }
}

func statusString(_ s: CNAuthorizationStatus) -> String {
    switch s {
    case .authorized: return "authorized"
    case .denied: return "denied"
    case .restricted: return "restricted"
    case .notDetermined: return "notDetermined"
    @unknown default: return "unknown"
    }
}

func currentAuthStatus() -> CNAuthorizationStatus {
    return CNContactStore.authorizationStatus(for: .contacts)
}

// MARK: - stdin payload

struct WriteInput {
    var contactId: String
    var name: FieldEdit?
    var phone: FieldEdit?
    var email: FieldEdit?
    var address: AddressEdit?
}

// The structured mailing-address components Dunbar's single composed line was parsed into on the Node
// side (lib/contactsWrite.js `parsePostalAddress`). Only non-empty components are present.
struct AddressComponents {
    var street: String?
    var city: String?
    var state: String?
    var postalCode: String?
    var country: String?

    var isEmpty: Bool {
        return (street ?? "").isEmpty && (city ?? "").isEmpty && (state ?? "").isEmpty
            && (postalCode ?? "").isEmpty && (country ?? "").isEmpty
    }
}

// A mailing-address edit. `value` is the NEW structured address Dunbar wants on the card. `previous`
// (optional) is the composed single-line address Dunbar believes the card currently holds (its
// baseline) — used to target the ONE postal address to update, so we never touch another address.
struct AddressEdit {
    var value: AddressComponents
    var previous: String?
}

// A single field edit. `value` is the NEW value Dunbar wants on the card. `previous` (optional) is the
// value Dunbar believes the card currently holds (its baseline) — used to target the exact labeled
// value to update for multi-value phone/email, so we never touch the user's other numbers/emails.
struct FieldEdit {
    var value: String
    var previous: String?
}

func parseFieldEdit(_ raw: Any?) -> FieldEdit? {
    if let s = raw as? String {
        let t = s.trimmingCharacters(in: .whitespacesAndNewlines)
        return t.isEmpty ? nil : FieldEdit(value: t, previous: nil)
    }
    if let obj = raw as? [String: Any] {
        guard let v = obj["value"] as? String else { return nil }
        let t = v.trimmingCharacters(in: .whitespacesAndNewlines)
        if t.isEmpty { return nil }
        let prev = (obj["previous"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        return FieldEdit(value: t, previous: (prev?.isEmpty ?? true) ? nil : prev)
    }
    return nil
}

func parseAddressComponents(_ raw: Any?) -> AddressComponents? {
    guard let obj = raw as? [String: Any] else { return nil }
    func str(_ key: String) -> String? {
        guard let v = obj[key] as? String else { return nil }
        let t = v.trimmingCharacters(in: .whitespacesAndNewlines)
        return t.isEmpty ? nil : t
    }
    let comps = AddressComponents(
        street: str("street"),
        city: str("city"),
        state: str("state"),
        postalCode: str("postalCode"),
        country: str("country")
    )
    return comps.isEmpty ? nil : comps
}

func parseAddressEdit(_ raw: Any?) -> AddressEdit? {
    guard let obj = raw as? [String: Any],
          let comps = parseAddressComponents(obj["value"])
    else { return nil }
    let prev = (obj["previous"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
    return AddressEdit(value: comps, previous: (prev?.isEmpty ?? true) ? nil : prev)
}

func readWriteInput() -> WriteInput? {
    let data = FileHandle.standardInput.readDataToEndOfFile()
    guard !data.isEmpty,
          let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          let contactId = (obj["contactId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
          !contactId.isEmpty
    else { return nil }
    return WriteInput(
        contactId: contactId,
        name: parseFieldEdit(obj["name"]),
        phone: parseFieldEdit(obj["phone"]),
        email: parseFieldEdit(obj["email"]),
        address: parseAddressEdit(obj["address"])
    )
}

// MARK: - matching helpers

/// Loose phone equality: compare digits only (last 10 when longer) so "+1 (415) 555-2671" and
/// "4155552671" match. Mirrors the Node normalizePhone/phoneMatchKey intent closely enough to find
/// the specific labeled value to update.
func phoneDigits(_ s: String) -> String {
    let digits = s.filter { $0.isNumber }
    return digits.count > 10 ? String(digits.suffix(10)) : digits
}

func phonesEqual(_ a: String, _ b: String) -> Bool {
    let da = phoneDigits(a), db = phoneDigits(b)
    return !da.isEmpty && da == db
}

func emailsEqual(_ a: String, _ b: String) -> Bool {
    return a.lowercased().trimmingCharacters(in: .whitespaces)
        == b.lowercased().trimmingCharacters(in: .whitespaces)
}

// MARK: - contact lookup

/// Fetch the mutable contact for `identifier`, tolerating the two id shapes Dunbar may have stored:
/// the raw CNContact.identifier, or the AddressBook ZUNIQUEID which can carry a ":ABPerson" suffix.
func fetchMutable(_ store: CNContactStore, _ identifier: String, keys: [CNKeyDescriptor]) -> CNMutableContact? {
    var candidates = [identifier]
    if let colon = identifier.firstIndex(of: ":") {
        candidates.append(String(identifier[..<colon]))
    }
    for cand in candidates {
        if let c = try? store.unifiedContact(withIdentifier: cand, keysToFetch: keys),
           let m = c.mutableCopy() as? CNMutableContact {
            return m
        }
    }
    return nil
}

// MARK: - field application (surgical, never wipes the set)

/// Apply a phone/email edit to a labeled-value array without replacing the whole set. Returns the new
/// array and whether anything changed. Priority: (1) value already present → no-op; (2) a value equal
/// to `previous` exists → update THAT entry in place (keeps its label); (3) otherwise INSERT a new
/// labeled value (CNLabelOther) and leave every existing entry intact.
func applyLabeledValue(
    _ existing: [CNLabeledValue<NSString>],
    edit: FieldEdit,
    equals: (String, String) -> Bool
) -> (result: [CNLabeledValue<NSString>], changed: Bool) {
    // Already present anywhere → nothing to do (idempotent).
    if existing.contains(where: { equals($0.value as String, edit.value) }) {
        return (existing, false)
    }
    var out = existing
    if let prev = edit.previous,
       let idx = out.firstIndex(where: { equals($0.value as String, prev) }) {
        let old = out[idx]
        out[idx] = CNLabeledValue(label: old.label, value: edit.value as NSString)
        return (out, true)
    }
    out.append(CNLabeledValue(label: CNLabelOther, value: edit.value as NSString))
    return (out, true)
}

func applyPhone(_ contact: CNMutableContact, _ edit: FieldEdit) -> Bool {
    let existing = contact.phoneNumbers.map {
        CNLabeledValue<NSString>(label: $0.label, value: $0.value.stringValue as NSString)
    }
    let (result, changed) = applyLabeledValue(existing, edit: edit, equals: phonesEqual)
    if changed {
        contact.phoneNumbers = result.map {
            CNLabeledValue(label: $0.label, value: CNPhoneNumber(stringValue: $0.value as String))
        }
    }
    return changed
}

func applyEmail(_ contact: CNMutableContact, _ edit: FieldEdit) -> Bool {
    let (result, changed) = applyLabeledValue(contact.emailAddresses, edit: edit, equals: emailsEqual)
    if changed { contact.emailAddresses = result }
    return changed
}

/// Apply a display-name edit to the structured name. Dunbar stores one display string; Contacts keeps
/// given/family separately. We split on the FIRST space (given = first token, family = the rest) —
/// the inverse of how Dunbar builds a display name (`[first,last].join(' ')`). Only changes the name
/// when the recomposed given+family differs from what's already on the card. Never clears a field:
/// a single-token name sets givenName and leaves familyName as-is only if that keeps it non-empty.
func applyName(_ contact: CNMutableContact, _ edit: FieldEdit) -> Bool {
    let full = edit.value.trimmingCharacters(in: .whitespacesAndNewlines)
    if full.isEmpty { return false }
    let current = [contact.givenName, contact.familyName]
        .filter { !$0.isEmpty }.joined(separator: " ")
    if current == full { return false }
    if let space = full.firstIndex(of: " ") {
        contact.givenName = String(full[..<space])
        contact.familyName = String(full[full.index(after: space)...])
            .trimmingCharacters(in: .whitespacesAndNewlines)
    } else {
        // Single token: set given, and only blank family if the card had none (avoid wiping a surname).
        contact.givenName = full
    }
    return true
}

// MARK: - postal address (surgical, updates the ONE address, never wipes another)

/// Compose a CNPostalAddress into the SAME single-line format Dunbar stores ("street, city, region
/// postal, country"), so an existing card address can be compared apples-to-apples against the caller's
/// `previous` baseline. Mirrors the app's `formatDeviceAddress` / the helper's `formatPostalAddress`
/// (CNPostalAddress.state == region). Empty parts are dropped; internal whitespace is collapsed.
func composePostalAddress(_ a: CNPostalAddress) -> String {
    func clean(_ v: String) -> String {
        return v.replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }
    let street = clean(a.street)
    let city = clean(a.city)
    let region = clean(a.state)
    let postalCode = clean(a.postalCode)
    let country = clean(a.country)
    let regionPostal = [region, postalCode].filter { !$0.isEmpty }.joined(separator: " ")
    return [street, city, regionPostal, country].filter { !$0.isEmpty }.joined(separator: ", ")
}

/// Build a fresh CNMutablePostalAddress from Dunbar's parsed components (only non-empty fields set).
func makePostalAddress(_ c: AddressComponents) -> CNMutablePostalAddress {
    let addr = CNMutablePostalAddress()
    if let s = c.street, !s.isEmpty { addr.street = s }
    if let s = c.city, !s.isEmpty { addr.city = s }
    if let s = c.state, !s.isEmpty { addr.state = s }
    if let s = c.postalCode, !s.isEmpty { addr.postalCode = s }
    if let s = c.country, !s.isEmpty { addr.country = s }
    return addr
}

/// Apply a mailing-address edit WITHOUT replacing the whole postal-address set. Priority mirrors the
/// phone/email discipline: (1) an existing address already composes to the new value → no-op; (2) an
/// address composing to `previous` (the baseline) exists → update THAT entry in place (keeps its
/// label); (3) else if the card has NO postal address → insert one (CNLabelHome); (4) otherwise leave
/// the set untouched (the orchestrator only sends a write when it's a safe, no-conflict update, so a
/// present-but-unmatched address is left alone rather than clobbered).
func applyAddress(_ contact: CNMutableContact, _ edit: AddressEdit) -> Bool {
    let newAddr = makePostalAddress(edit.value)
    let newComposed = composePostalAddress(newAddr)
    let existing = contact.postalAddresses

    // (1) Already present anywhere → idempotent no-op.
    if existing.contains(where: { composePostalAddress($0.value) == newComposed }) {
        return false
    }
    // (2) Update the entry that currently holds the baseline value (keep its label).
    if let prev = edit.previous, !prev.isEmpty,
       let idx = existing.firstIndex(where: { composePostalAddress($0.value) == prev }) {
        var out = existing
        out[idx] = CNLabeledValue(label: out[idx].label, value: newAddr)
        contact.postalAddresses = out
        return true
    }
    // (3) No postal address on the card → insert one.
    if existing.isEmpty {
        contact.postalAddresses = [CNLabeledValue(label: CNLabelHome, value: newAddr)]
        return true
    }
    // (4) Present but unmatched → leave the card's addresses untouched (safe skip).
    return false
}

// MARK: - write command

func runWrite() {
    guard currentAuthStatus() == .authorized else {
        emit(["ok": false, "code": "no-access", "error": "Contacts write access is not authorized."])
        exit(0)
    }
    guard let input = readWriteInput() else {
        emit(["ok": false, "code": "bad-input", "error": "Invalid or empty write payload on stdin."])
        exit(0)
    }
    let store = CNContactStore()
    let keys: [CNKeyDescriptor] = [
        CNContactGivenNameKey as CNKeyDescriptor,
        CNContactFamilyNameKey as CNKeyDescriptor,
        CNContactPhoneNumbersKey as CNKeyDescriptor,
        CNContactEmailAddressesKey as CNKeyDescriptor,
        CNContactPostalAddressesKey as CNKeyDescriptor,
    ]
    guard let contact = fetchMutable(store, input.contactId, keys: keys) else {
        emit(["ok": false, "code": "not-found",
              "error": "No contact matched identifier \(input.contactId)."])
        exit(0)
    }

    var updated: [String] = []
    if let e = input.name, applyName(contact, e) { updated.append("name") }
    if let e = input.phone, applyPhone(contact, e) { updated.append("phone") }
    if let e = input.email, applyEmail(contact, e) { updated.append("email") }
    if let e = input.address, applyAddress(contact, e) { updated.append("address") }

    if updated.isEmpty {
        // Nothing to change (card already matches). Report success with an empty update set so the
        // orchestrator can still advance its watermark.
        emit(["ok": true, "updated": [], "contactId": input.contactId])
        exit(0)
    }

    let save = CNSaveRequest()
    save.update(contact)
    do {
        try store.execute(save)
        emit(["ok": true, "updated": updated, "contactId": input.contactId])
    } catch {
        emit(["ok": false, "code": "save-failed",
              "error": "CNSaveRequest failed: \(error.localizedDescription)"])
    }
    exit(0)
}

// MARK: - entry point

// DEV prompt fix: make this helper its own TCC responsibility root before any Contacts call (no-op
// unless DUNBAR_CW_DISCLAIM=1). See disclaimResponsibilityIfRequested for the full rationale.
disclaimResponsibilityIfRequested()

let args = CommandLine.arguments
let command = args.count > 1 ? args[1] : ""

switch command {
case "auth-status":
    emit(["status": statusString(currentAuthStatus())])
case "request-access":
    // Requesting access shows the system prompt the FIRST time only; thereafter it resolves to the
    // stored decision. The result is reported as the resulting authorization status.
    let store = CNContactStore()
    let sem = DispatchSemaphore(value: 0)
    store.requestAccess(for: .contacts) { _, reqErr in
        if let reqErr = reqErr {
            let ns = reqErr as NSError
            err("request-access error: \(reqErr.localizedDescription) [domain=\(ns.domain) code=\(ns.code)]")
        }
        sem.signal()
    }
    sem.wait()
    emit(["status": statusString(currentAuthStatus())])
case "write":
    runWrite()
default:
    emit(["ok": false, "code": "bad-command",
          "error": "Unknown command. Use: auth-status | request-access | write"])
    exit(2)
}
