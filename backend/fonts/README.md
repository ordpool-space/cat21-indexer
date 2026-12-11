# Fonts for the cat images

`image.webp` and `social.png` are rendered from the cat SVG with sharp (librsvg). Two cat backgrounds carry text, so the render needs fonts. They ship here instead of coming from the host, because a host without fonts renders every letter as a box.

| File | Source | SHA-256 |
|---|---|---|
| `DejaVuSerif.ttf` | DejaVu 2.37, `dejavu-fonts-ttf-2.37.tar.bz2` from github.com/dejavu-fonts/dejavu-fonts release `version_2_37` | `42d1edeb7952f31b1f96d767ed7030b08a39e0c372b0071641518864e2bffb51` |
| `DejaVuSerif-Bold.ttf` | same | `c47b5527bcdc8dcf9ea8c77054454c5a884beaca2f44851a2a823ee639cbf07f` |
| `DejaVuSansMono-Bold.ttf` | same | `bce60f1b4421acd9ea51ba6623d7024ecbe6817a953e3654df62a5e6bdf8f769` |

Archive SHA-256: `fa9ca4d13871dd122f61258a80d01751d603b4d3ee14095d65453b4e846e17d7`. License: `LICENSE` (Bitstream Vera, DejaVu changes public domain).

`fonts.conf` maps the families the SVGs ask for onto these files. `src/render-fonts.ts` points sharp at it and checks at boot that text renders as glyphs; while it does not, the image routes answer 503 instead of a broken image.
