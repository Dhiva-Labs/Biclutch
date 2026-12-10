'use strict';

// Product identity. The name comes from package.json (productName), so a
// rename is a package.json change; everything user-visible reads it here.

const pkg = require('../../package.json');

const product = Object.freeze({
  name: pkg.productName, // "Biclutch"
  id: pkg.name, // "biclutch"
  version: pkg.version,
  scheme: 'biclutch', // internal pages: biclutch://settings
});

module.exports = { product };
