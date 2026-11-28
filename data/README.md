# data

- `zip-centroids.json` — the centre of each US ZIP code, used to place an
  office on the map until its street address has been geocoded.
- `zip-county.json` — ZIP code to county (`"75201": "TX|Dallas"`), plus a
  town-to-county table that corrects ZIPs straddling a county line. Counties
  are the territory zones. Ohio, Kentucky and Indiana were built first, from
  two public datasets cross-checked against each other; the rest of the
  country was added by `scripts/build-zip-county.js` from the GeoNames US
  postal code file.

GeoNames data is licensed under the Creative Commons Attribution 4.0 License
(https://creativecommons.org/licenses/by/4.0/), © GeoNames
(https://www.geonames.org/).
