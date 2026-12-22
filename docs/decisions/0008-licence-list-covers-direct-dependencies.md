---
status: accepted
---

# The licence list covers the packages this repo lists itself

## Context and problem statement

`docs/dependencies.md` lists the allowed licences and asks for an ADR for anything else, without saying whether that includes what a package brings in. TrueForge 0.189 adds Mermaid's tree, with one package under the Unlicense (`robust-predicates`). Read strictly, the rule was already broken: `tweetnacl`, `fast-sha256` and `big-integer` (Unlicense), `glob` and `minimatch` (BlueOak-1.0.0), `argparse` (PSF-2.0) and `sharp`'s libvips (LGPL-3.0) were installed before.

## Decision outcome

The list is for packages in a `package.json` of this repo. What they bring in isn't checked against it.

The reason is that the repo publishes only its own source. Nobody gets a copy of those packages from it, so their licences ask nothing of it.

### Consequences

- Good: the rule says what has been done all along, and a TrueForge bump doesn't need an ADR for each package under it.
- Bad: nothing notices an unusual licence deeper in the tree. If the repo ever ships a bundle or an image, check the whole tree first.
