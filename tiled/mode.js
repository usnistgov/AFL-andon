'use strict';

// Ownership is a card setting, independent of its YAML and driver routing.
function isExistingTiled(card) {
  return card?.server_type === 'tiled' && card.tiled_mode === 'existing';
}

const existingTiledError = 'This existing Tiled server is monitored only; manage it outside Andon.';

module.exports = { isExistingTiled, existingTiledError };
