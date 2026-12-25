# Embedded Bots memory engine

This directory vendors the standalone engine that Bots ships for local
development. It is the `dk-dsh-mem` package's Bots entry, not its DSH Cordis
plugin. The snapshot includes local lint-only regex and hygiene fixes plus
optional `sources` task-provenance frontmatter (preserved across pins, updates,
and Auto-Dream merges) and `adapter.resolveTaskSource` support for `memory_write`.

- Upstream package: `dk-dsh-mem` version `0.0.2`, protocol `dsh-memory-engine/v1`
- Upstream source repository: `../dk-dsh-mem` (the owner's local checkout)
- Source revision: `dc65277e607618be94182b40007e9ddce4468957`
- Included files: `bots.js`, `bots-memory.json`, and the transitive dependency
  graph under `src/` listed by `bots-memory.json` (`contract.js`,
  `engine-factory.js`, `history-store.js`, `memory-engine.js`,
  `memory-store.js`, `scope.js`, `service.js`)
- Excluded files: the DSH-only entry (`index.js`), `src/dsh-integration.js`,
  `src/http-api.js`, and test/evaluation tooling

`bots-memory.json` records the SHA-256 digest of every included engine file in
this snapshot. Whenever an included file is reviewed and changed, update the
manifest in the same change and verify the digests. Keep upstream source
untouched; a future upstream refresh should be reviewed as a complete diff.

At the recorded revision the upstream package declared `"private": true` and
had no license file or `license` field. This snapshot preserves the original
file headers and declarations; it does not add or claim any license. The owner
authorized inclusion of this snapshot in the public Bots repository. Package
publication and licensing terms still require separate review.
