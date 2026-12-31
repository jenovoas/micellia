import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const dashboardRoot = resolve(process.cwd());
const home = readFileSync(join(dashboardRoot, "index.html"), "utf8");
const llms = readFileSync(join(dashboardRoot, "llms.txt"), "utf8");
const publicCss = readFileSync(join(dashboardRoot, "public.css"), "utf8");

const faqEntries: Array<[string, string]> = [
    [
        "¿Qué hace Micelia?",
        "Cultivamos hongo ostra de manera técnica y responsable, desde Curanilahue, con recursos locales y procesos de bajo impacto.",
    ],
    ["¿Dónde están?", "Estamos en Curanilahue, provincia de Arauco."],
    [
        "¿Cómo cultivamos el hongo ostra?",
        "Usamos paja de trigo de productores de la zona, preparamos el sustrato, incorporamos micelio en condiciones controladas y cuidamos el ambiente de incubación y fructificación antes de cosechar.",
    ],
    [
        "¿Qué es Camino Micelia?",
        "Es nuestra revista digital editorial sobre hongos y su impacto en la vida y el planeta.",
    ],
    [
        "¿Cómo sé qué hay disponible?",
        "Nuestro catálogo es referencial; confirma con nosotros la disponibilidad y la entrega.",
    ],
];

describe("Preguntas frecuentes públicas", () => {
    it("muestra una sola sección semántica con las cinco respuestas exactas", () => {
        const section = home.match(/<section id="preguntas"[\s\S]*?<\/section>/)?.[0];
        expect(section).toBeDefined();
        expect(section).toContain("aria-labelledby=\"faq-title\"");
        expect(section).toContain("<dl class=\"faq-list\">");
        expect((home.match(/id="preguntas"/g) ?? [])).toHaveLength(1);
        expect(home).toContain("href=\"#preguntas\" class=\"nav-link\"");

        for (const [question, answer] of faqEntries) {
            expect(section).toContain(`<dt>${question}</dt>`);
            expect(section).toContain(`<dd>${answer}</dd>`);
            expect(llms).toContain(`[${question}](https://micelia.pinguinoseguro.cl/#preguntas): ${answer}`);
        }
    });

    it("adapta el listado a una columna en móvil", () => {
        expect(publicCss).toMatch(/@media\s*\(max-width:\s*700px\)[\s\S]*?\.faq-list\s*\{\s*grid-template-columns:\s*minmax\(0,\s*1fr\)/);
    });
});
