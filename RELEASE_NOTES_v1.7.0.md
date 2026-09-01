Server `v1.7.0` and Android client `v0.8.0` add synchronized client naming, Incus version and daemon-uptime reporting, and a more compact Android interface.

## Server v1.7.0

### Added

- Added authenticated APIs for reading and changing the current mobile client name.
- Added two-way client-name synchronization between Android and the server dashboard.
- New pairings initialize the canonical display name from the name reported by Android.
- Added Incus server-version reporting for managed remotes.
- Added Incus daemon uptime reporting from the trusted `/1.0/metrics` endpoint.
- Added Incus and Uptime columns to the Authorized Incus Servers table.
- Added Android app-version synchronization during authenticated API use.
- Added server release metadata for Android `v0.8.0`.

### Improved

- Client names are consistently resolved from the canonical display name.
- Dashboard and Android rename operations use the same validation rules.
- Remote version and uptime probes run concurrently.
- Remote inventory can be reused while collecting detailed server information.
- The admin console identifies itself as server `v1.7.0`.

### Security and Audit Behavior

- Client identity remains anchored to the stable device ID.
- Rename operations create an audit event containing the old and new names.
- Historical audit records retain the actor name recorded when each event occurred.
- Renaming a client does not rewrite historical audit evidence.
- Future activity uses the client’s current canonical display name.

## Android Client v0.8.0

### Added

- Added client renaming from the Android Connection Details panel.
- Added synchronization of server-dashboard name changes back to Android.
- Added automatic migration from legacy `Scott Android Phone` and `Scott Mobile Phone` defaults.
- Added manufacturer and model based default names for new installations.
- Added Incus server version and daemon uptime to server cards.
- Added authenticated app-version reporting to the server.
- Added themed Change Server and Rename Client dialogs.

### Improved

- Preserves an existing custom local name during legacy-name migration.
- Consolidated redundant connection and client-name controls.
- Compacted server cards and moved navigation chevrons beside the content.
- Uses adaptive uptime formatting such as `<1m`, `37m`, `6h 14m`, and `3d 20h`.
- Keeps version and uptime on one line when screen width permits.
- Preserves existing pairing credentials during an in-place upgrade.

### Fixed

- Removed the hardcoded Scott client name for new users.
- Fixed unrelated users appearing in server logs as `Scott Android Phone`.
- Fixed server-side renames not appearing on the Android client.
- Fixed Android-side renames not becoming the canonical server audit name.
- Fixed the inline client-name editor being obscured by the on-screen keyboard.
- Fixed excessive blank space at the bottom of Android server cards.
- Fixed unthemed white rename and server-change dialogs.

## Android APK

`ScottiBYTE-Incus-Mobile-Android-v0.8.0-debug.apk`
