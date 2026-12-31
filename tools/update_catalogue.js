'use strict';
/*
 * One-off edit of public/data/vehicles.json: adds the Van body type, the first model
 * year offered, and a few more vans. Safe to run again; it changes nothing the second time.
 *
 *   node tools/update_catalogue.js
 */
const fs = require('fs');
const path = require('path');

const file = path.join(__dirname, '..', 'public', 'data', 'vehicles.json');
const cat = JSON.parse(fs.readFileSync(file, 'utf8'));

if (!cat.bodies.includes('Van')) cat.bodies.push('Van');
cat.yearMin = 1990; // the newest year offered is always next year, worked out when the app runs

const vans = {
  Chevrolet: ['Express'],
  Chrysler: ['Pacifica', 'Town & Country', 'Voyager'],
  Dodge: ['Grand Caravan'],
  Ford: ['Transit', 'Transit Connect', 'E-Series'],
  GMC: ['Savana'],
  Honda: ['Odyssey'],
  Kia: ['Carnival', 'Sedona'],
  'Mercedes-Benz': ['Sprinter', 'Metris'],
  Nissan: ['NV200', 'Quest'],
  Ram: ['ProMaster', 'ProMaster City'],
  Toyota: ['Sienna'],
  Volkswagen: ['ID. Buzz'],
};
for (const [make, models] of Object.entries(vans)) {
  for (const model of models) cat.makes[make][model] = ['Van'];
  cat.makes[make] = Object.fromEntries(Object.entries(cat.makes[make]).sort((a, b) => a[0].toLowerCase().localeCompare(b[0].toLowerCase())));
}
cat.note =
  'Starter catalogue for the prototype, written by hand. Model lists and body types are not complete, and models are not limited to the years they were sold. Each model maps to the body types offered, the first one being the usual one.';

fs.writeFileSync(file, JSON.stringify(cat, null, 1));
const models = Object.values(cat.makes).reduce((n, m) => n + Object.keys(m).length, 0);
const noBody = Object.entries(cat.makes).flatMap(([mk, m]) => Object.entries(m).filter(([, b]) => !b.length).map(([name]) => `${mk} ${name}`));
console.log(`${Object.keys(cat.makes).length} makes, ${models} models, bodies: ${cat.bodies.join(', ')}`);
console.log(noBody.length ? 'Models with no body type: ' + noBody.join(', ') : 'Every model has a body type.');
