#!/bin/zsh -l
# Finder opens this script in Terminal with the mailbox owner's permissions.
cd -- "${0:A:h}" || exit 1
if ! command -v node >/dev/null && [[ -r "${NVM_DIR:-$HOME/.nvm}/nvm.sh" ]]; then
  source "${NVM_DIR:-$HOME/.nvm}/nvm.sh"
fi
node scripts/mailbox-run.mjs stop
