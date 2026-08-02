// swift-tools-version: 5.9
import PackageDescription

// Native Contacts WRITE helper for Dunbar (Phase B step 1).
//
// The desktop already READS the macOS AddressBook by opening its SQLite file directly
// (dunbar-helper/src/contacts.js) — but that path can NEVER write. Writing must go through Apple's
// Contacts.framework (CNContactStore + CNSaveRequest), which is only reachable from native code.
// This is a tiny Swift command-line tool the Electron main process spawns via child_process
// (lib/contactsWrite.js), mirroring the existing native/fm-helper packaging + signing story.
//
// macOS 11+ has the Contacts framework symbols this uses; keep the floor low so it builds on any
// machine that can build the app.
let package = Package(
    name: "ContactsWriter",
    platforms: [.macOS("11.0")],
    targets: [
        .executableTarget(
            name: "contacts-writer"
        )
    ]
)
