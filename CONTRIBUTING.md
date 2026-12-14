# Contributing

Use Node.js 24.21.x and the repository lockfile. Open an issue with a minimal reproduction and exact package/host versions before substantial API changes. Keep application-specific data and secrets out of issues, examples and tests. For sensitive security reports contact the maintainers privately; do not post exploit details publicly.

## Development

Follow the README development steps, then run npm run type-check, npm test, npm run build and npm pack. Review the packed file list and exercise real consumer behavior for integration changes. Add regression tests and update documentation for public API changes. Do not modify published versions or existing release tags.

## Pull requests

Use focused changes; explain why the change is needed, describe compatibility and list the tests actually run. Review transaction correctness, privacy and backward compatibility. CI must pass before merging. npm publication is a separate maintainer action through the configured trusted publisher.
