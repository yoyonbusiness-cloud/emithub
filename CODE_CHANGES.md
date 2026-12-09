# Change log

## Unreleased

- Prepare ignored browser vendor assets automatically for `npm start` and `npm test`.
- Add 192px and 512px PWA icons and cache them with the offline application shell.
- Render peer-controlled names, filenames, and toast content as text instead of HTML.
- Issue creator capabilities from the server and require them for creator-only room settings.
- Require the room's destruction vote flow to destroy a room with multiple participants.
- Expire unfinished hosted uploads after 30 minutes of inactivity, refreshing the deadline as chunks arrive.
- Describe the server's in-memory room chat history accurately in the interface.
- Increase passphrase PBKDF2 work and derive a distinct salt per room.
- Add automated CI and JavaScript lint checks; remove the unused `isomorphic-git` development dependency.

Earlier project history is available in the Git log.
