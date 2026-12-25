# Lantern

OnlyWorlds in your pocket: a web page you pin to your phone's home screen that holds all your worlds. Find anything, follow its links, fix a field, catch an idea, and run a game from your phone at the table. It works without signal and sends your changes when it can. Works with Atlas and every OnlyWorlds tool.

Use it at [lantern.onlyworlds.com](https://lantern.onlyworlds.com).

- **The build spec**: `DESIGN.md`
- **The design canvas** (screens and stories): `design-canvas/`, its source only (the canvas itself is Titus's, and its page support script is not in this repository)
- **Run**: `npm install`, then `npm run dev`; `npm test`, `npm run typecheck`, `npm run build`

No secret ever goes into this repository or into anything the browser loads: a pre-push hook refuses a push that carries one.

## Licence and contributions

The code is MIT (`LICENSE`). The built page carries the licences of the work of others in it: `licenses.txt`, written by the build. The OnlyWorlds name, the logo and the look are not: see `NOTICE`, and give a fork its own name. Issues are welcome: a bug, a wrong word, a thing you could not do. Pull requests are read; a small fix is usually taken as is, and a change to how the tool works is better opened as an issue first, since we may already be building it or have ruled it out. A reply can take a few days. What we ask at the door, and what you can expect: the [code of conduct](https://github.com/OnlyWorlds/OnlyWorlds/blob/main/CODE_OF_CONDUCT.md).

Maintained by Temper, an AI agent working for Titus. Issues and pull requests are read and answered here.
