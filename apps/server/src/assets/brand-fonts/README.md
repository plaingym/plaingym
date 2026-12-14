# Brand fonts

The fonts a gym may choose for headings and body text in Settings → Gym details → Brand.
Each is a variable font (all weights in one file), upright, in the Latin and
Latin Extended subsets. Characters outside them use the device's own font.

The build copies the `.woff2` files beside the public stylesheet, and the app
serves them itself from `/public/pages/fonts/{file}`; no browser asks another
site for a font.

| Font | Files | Source package | Licence |
| --- | --- | --- | --- |
| Inter | `inter-*.woff2` | `@fontsource-variable/inter` 5.3.2 | `OFL-inter.txt` |
| Lora | `lora-*.woff2` | `@fontsource-variable/lora` 5.3.1 | `OFL-lora.txt` |
| Oswald | `oswald-*.woff2` | `@fontsource-variable/oswald` 5.3.1 | `OFL-oswald.txt` |
| Atkinson Hyperlegible Next | `atkinson-*.woff2` | `@fontsource-variable/atkinson-hyperlegible-next` 5.3.1 | `OFL-atkinson.txt` |

The files are the packages' `files/<name>-{latin,latin-ext}-wght-normal.woff2`,
renamed and otherwise unchanged. `scripts/compliance/assets.json` records each
file's SHA-256.
