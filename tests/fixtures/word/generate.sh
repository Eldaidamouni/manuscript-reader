#!/bin/sh
# Rebuilds the Word fixtures with the bundled Pandoc. Run from any folder.
set -eu
cd "$(dirname "$0")"
pandoc=../../../.tools/pandoc
# A fixed date keeps the files the same from run to run.
export SOURCE_DATE_EPOCH=1767225600
for name in sections bold-lines heading-one title methods-only title-references title-bold-lines raised-citations; do
  "$pandoc" --from=markdown --to=docx --resource-path=. --output="$name.docx" "$name.md"
done
