#!/usr/bin/env python3
"""Genera rastreo/nucleo.js (navegador) y rastreo/worker.js (Cloudflare) a partir de
las plantillas, tomando la flota y los aeródromos directamente de index.html
para que nunca queden desincronizados.

Uso:  python3 rastreo/construir.py
"""
import json, re, pathlib

RAIZ = pathlib.Path(__file__).resolve().parent.parent
R = RAIZ / "rastreo"

# Códigos ADS-B (ICAO24) de la flota
HEX = {
    "EJC-1106": "0ACA53", "EJC-1108": "0ACA88", "EJC-1101": "0AC9C6", "EJC-1116": "0AC9FC",
    "EJC-1117": "0ACA87", "EJC-1118": "0AC40A", "EJC-1124": "0AC0F1", "EJC-1120": "0ACA4E",
    "EJC-1125": "0ACA4B", "EJC-1126": "0AC10B", "EJC-1132": "0ACA48", "EJC-1133": "0ACA47",
    "EJC-1134": "0AC74F", "EJC-1135": "0AC74E", "EJC-1136": "0AC74D", "EJC-1138": "0AC74C",
    "EJC-1139": "0AC343", "EJC-1140": "0AC385", "EJC-1146": "0AC74A", "EJC-1147": "0AC749",
}

html = (RAIZ / "index.html").read_text(encoding="utf-8")

linea = next(l for l in html.split("\n") if "var AEROPUERTOS =" in l)
aerodromos = json.loads(linea.strip()[len("var AEROPUERTOS = "):-1])

i = html.index("var FLOTA_DEFAULT"); j = html.index("];", i)
flota = []
for l in html[i:j].split("\n"):
    m = re.search(r"\{.*\}", l)
    if not m:
        continue
    d = json.loads(m.group(0))
    flota.append({"matricula": d["matricula"], "modelo": d["modelo"], "tipo": d["tipoSpecs"], "hex": HEX.get(d["matricula"])})
flota.sort(key=lambda a: a["matricula"])

nucleo = (R / "nucleo.plantilla.js").read_text(encoding="utf-8")
nucleo = nucleo.replace("/*__FLOTA__*/[]", json.dumps(flota, ensure_ascii=False))
nucleo = nucleo.replace("/*__AERODROMOS__*/{}", json.dumps(aerodromos, ensure_ascii=False))
nucleo = nucleo.replace("ARCHIVO GENERADO por rastreo/construir.py a partir de esta plantilla.",
                        "ARCHIVO GENERADO por rastreo/construir.py — edita nucleo.plantilla.js, no este archivo.")
(R / "nucleo.js").write_text(nucleo, encoding="utf-8")

prompt = (R / "prompt-sistema.txt").read_text(encoding="utf-8")
esquema = json.loads((R / "esquema-eventos.json").read_text(encoding="utf-8"))
worker = (R / "worker.plantilla.js").read_text(encoding="utf-8")
worker = worker.replace("/*__NUCLEO__*/", nucleo)
worker = worker.replace('/*__PROMPT__*/""', json.dumps(prompt, ensure_ascii=False))
worker = worker.replace("/*__ESQUEMA__*/{}", json.dumps(esquema, ensure_ascii=False, indent=2))
(R / "worker.js").write_text(worker, encoding="utf-8")

print(f"OK · {len(flota)} aeronaves · {len(aerodromos)} aeródromos · nucleo.js y worker.js generados")
