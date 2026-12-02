# The e2e suite on Linux, under Xvfb. `launchApp` starts one Xvfb display per worker.
# Keep the tag on the @playwright/test version in package.json.
FROM mcr.microsoft.com/playwright:v1.64.1-noble

# zsh for the panes, and a compiler for node-pty.
RUN apt-get update && apt-get install -y --no-install-recommends zsh make g++ \
    && rm -rf /var/lib/apt/lists/*

USER pwuser
# An empty ~/.zshrc, or zsh's first-run wizard reads the keys the specs type.
RUN mkdir ~/steward && git config --global user.name e2e && git config --global user.email e2e@localhost \
    && git config --global init.defaultBranch main && touch ~/.zshrc
WORKDIR /home/pwuser/steward
COPY --chown=pwuser:pwuser package.json package-lock.json ./
# npm 11 runs no dependency install scripts by default, and Electron's fetches the binary.
RUN npm ci && node node_modules/electron/install.js
COPY --chown=pwuser:pwuser . .
RUN npm run build
CMD ["npx", "playwright", "test"]
