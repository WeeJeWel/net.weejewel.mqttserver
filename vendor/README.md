# Aedes MQTT 5 snapshot

This npm tarball is an experimental MQTT 5 build, not an official Aedes release.
It combines Aedes' `mqttv5` commit `9baa1c123dfe4b581e3af6b92fc3d1fae43217c7`
with the runtime changes from upstream `v1.2.0`
(`74f06a3f800e895e0d97ebd61fb772434a1b15af`), including fixes
GHSA-52qw-whmv-87c5, GHSA-5jvp-3p2v-5qgf and GHSA-p8r9-qf8w-p73r.
The adjacent patch is the runtime diff against the MQTT 5 commit.

To reconstruct the package: apply the patch to that MQTT 5 commit. Stage
`aedes.js`, `aedes.d.ts`, `lib/`, `types/` and `LICENSE` in a clean directory.
Use the upstream package metadata for the name, description, exports, type,
types, engines, dependencies, license and repository. Set the version to
`2.0.0-beta.1+homey.1` and update `aedes-persistence` to `^11.0.0`, matching
the upstream stable fix set. Run `npm pack --ignore-scripts` in that directory.
The app's lockfile pins the archived bytes and runtime dependencies.

Replace this snapshot with an official patched MQTT 5 release when available.
The app requires Homey firmware 12.9.0 or newer (Node.js 22).
