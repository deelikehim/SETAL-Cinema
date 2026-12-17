#!/bin/sh
# Rebuild local browsing thumbnails after changing poster files. Requires ImageMagick.
set -eu
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
node --input-type=module -e '
import fs from "node:fs";
const all=Object.values(JSON.parse(fs.readFileSync("dist/client/catalog.json"))).flat();
for(const path of new Set(all.map(x=>x?.poster)))if(/^img\/[\w-]+\.webp$/.test(path)&&fs.existsSync("dist/client/"+path))console.log("dist/client/"+path);
' | xargs -P 4 -I {} convert '{}' -thumbnail '128x192>' -quality 55 -strip -set filename:name '%t' "$tmp/%[filename:name].webp"
node --input-type=module -e '
import fs from "node:fs";
const root=process.argv[1],images={};
for(const name of fs.readdirSync(root).sort())images[name]=fs.readFileSync(root+"/"+name).toString("base64");
fs.writeFileSync("scripts/thumbs.json",JSON.stringify(images));
' "$tmp"
