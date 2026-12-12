// Рисует chart.mmd скилла statechart в SVG рендерером Pele 1.9.0 (references/render.md скилла):
// node render-chart.ts <chart.mmd> <chart.svg>. Pele ставится вне репозитория:
// npm install --prefix "$PELE_DIR" pele@1.9.0 (по умолчанию ~/.local/share/pele-1.9.0).
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [mmd, svgOut] = process.argv.slice(2);
if (!mmd || !svgOut) {
  console.error("usage: node render-chart.ts <chart.mmd> <chart.svg>");
  process.exit(2);
}
const dir = process.env.PELE_DIR || join(homedir(), ".local/share/pele-1.9.0");
const entry = createRequire(join(dir, "package.json")).resolve("pele");
// Pele 1.9.0 лежит вне репозитория, его типов проверка не видит: нужная часть API здесь.
type Pele = {
  render: (
    text: string,
    options: { limit: number; outputLimit: number; maxEdges: number },
  ) => { svg: string };
  PeleError: abstract new (...args: never[]) => Error;
};
const { render, PeleError } = (await import(pathToFileURL(entry).href)) as Pele;

// Цвета групп и меток - из references/render.md скилла statechart; метки после групп.
// Фон рисуется сам: без него тёмная тема на белой странице прячет стрелки в дорожках.
const STYLE = `<style>
.pele{background:var(--pele-bg);--pele-bg:#ffffff;--pele-fg:#1c1c1c;--pele-muted:#656565;--pele-line:#808080;--pele-surface:#fcfcfc;--pele-surface-alt:#f1f1f1;--pele-border:#c9c9c9}
.pele .blue rect{fill:#c3e0ff}.pele .orange rect{fill:#f0d3bf}.pele .purple rect{fill:#e3d5ff}
.pele .yellow rect{fill:#f0dcbf}.pele .teal rect{fill:#bfe3df}.pele .tan rect{fill:#e5d9ce}.pele .pink rect{fill:#ffcbe6}
.pele .breaks rect{fill:#ffecee!important;stroke:#e72e3b!important;stroke-width:2.5px!important}
.pele .breaks text{fill:#cd2834!important}
.pele .mayBreak rect{fill:#fff3e6!important;stroke:#e8730c!important;stroke-width:2.5px!important}
.pele .mayBreak text{fill:#b85a06!important}
.pele .bugPath rect{stroke:#1680f3!important;stroke-width:2.5px!important}
.pele .repeats rect{stroke:#9b35d6!important;stroke-width:2.5px!important;stroke-dasharray:6 3}
@media (prefers-color-scheme:dark){
.pele{--pele-bg:#1f1f1f;--pele-fg:#f5f5f5;--pele-muted:#acacac;--pele-line:#939393;--pele-surface:#121212;--pele-surface-alt:#2c2c2c;--pele-border:#4e4e4e}
.pele .blue rect{fill:#1b3857}.pele .orange rect{fill:#573117}.pele .purple rect{fill:#3c2e57}
.pele .yellow rect{fill:#573d17}.pele .teal rect{fill:#174641}.pele .tan rect{fill:#3d3127}.pele .pink rect{fill:#57233e}
.pele .breaks rect{fill:#2e2021!important;stroke:#cf2b35!important}.pele .breaks text{fill:#ff6463!important}
.pele .mayBreak rect{fill:#2e2619!important;stroke:#d0700f!important}.pele .mayBreak text{fill:#ffa257!important}
.pele .bugPath rect{stroke:#116dd2!important}.pele .repeats rect{stroke:#9a3fcf!important}}
</style>`;

const text = readFileSync(mmd, "utf8");
let svg: string;
try {
  ({ svg } = render(text, {
    limit: 1_000_000,
    outputLimit: 8_000_000,
    maxEdges: 10_000,
  }));
} catch (error) {
  if (error instanceof PeleError) {
    console.error(`Pele could not render ${mmd}: ${error.message}\n${text}`);
    process.exit(1);
  }
  throw error;
}
const open = svg.indexOf(">", svg.indexOf("<svg")) + 1;
writeFileSync(svgOut, `${svg.slice(0, open)}${STYLE}${svg.slice(open)}\n`);
