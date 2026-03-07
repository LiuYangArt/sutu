#!/usr/bin/env bash
# Sutu development helper for macOS/Linux
# Usage:
#   ./dev/dev.sh                # interactive menu
#   ./dev/dev.sh <command>      # command mode

set -u

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$PROJECT_DIR" || exit 1

DEFAULT_PAGES_PROJECT="sutu-web-mvp"
DEFAULT_PAGES_PRODUCTION_BRANCH="master"

if [[ -t 1 ]]; then
  C_RESET=$'\033[0m'
  C_CYAN=$'\033[36m'
  C_GREEN=$'\033[32m'
  C_RED=$'\033[31m'
  C_YELLOW=$'\033[33m'
else
  C_RESET=""
  C_CYAN=""
  C_GREEN=""
  C_RED=""
  C_YELLOW=""
fi

log_step() { printf "%s[Sutu] %s%s\n" "$C_CYAN" "$1" "$C_RESET"; }
log_ok() { printf "%s[Sutu] %s%s\n" "$C_GREEN" "$1" "$C_RESET"; }
log_warn() { printf "%s[Sutu] %s%s\n" "$C_YELLOW" "$1" "$C_RESET"; }
log_err() { printf "%s[Sutu] ERROR: %s%s\n" "$C_RED" "$1" "$C_RESET" >&2; }

pause_if_interactive() {
  if [[ -z "${1:-}" ]]; then
    printf "\nPress Enter to continue..."
    read -r _
  fi
}

run_cmd() {
  "$@"
  local ec=$?
  if [[ $ec -ne 0 ]]; then
    log_err "Command failed ($ec): $*"
    return $ec
  fi
  return 0
}

ensure_homebrew() {
  if command -v brew >/dev/null 2>&1; then
    return 0
  fi

  log_err "Homebrew is not installed."
  printf "Install it first:\n"
  printf '/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"\n'
  return 1
}

ensure_xcode_clt() {
  if xcode-select -p >/dev/null 2>&1; then
    log_ok "Xcode Command Line Tools detected."
    return 0
  fi

  log_warn "Xcode Command Line Tools not found. Triggering installer..."
  xcode-select --install >/dev/null 2>&1 || true
  log_warn "Please complete the installer UI, then rerun this command."
  return 1
}

ensure_node() {
  if command -v node >/dev/null 2>&1; then
    local node_version
    node_version="$(node -v)"
    log_ok "Node detected: ${node_version}"
    return 0
  fi

  ensure_homebrew || return 1
  log_step "Installing Node.js via Homebrew..."
  run_cmd brew install node || return 1
  log_ok "Node installed."
}

ensure_pnpm() {
  if command -v pnpm >/dev/null 2>&1; then
    local pnpm_version
    pnpm_version="$(pnpm -v)"
    log_ok "pnpm detected: ${pnpm_version}"
    return 0
  fi

  if command -v corepack >/dev/null 2>&1; then
    log_step "Enabling pnpm via Corepack..."
    run_cmd corepack enable || return 1
    run_cmd corepack prepare pnpm@latest --activate || return 1
  else
    log_step "Corepack not found; installing pnpm globally via npm..."
    run_cmd npm install -g pnpm || return 1
  fi

  if ! command -v pnpm >/dev/null 2>&1; then
    log_err "pnpm install finished but command is still unavailable."
    log_warn "Try reopening terminal, then run again."
    return 1
  fi

  log_ok "pnpm installed: $(pnpm -v)"
}

ensure_rust() {
  if command -v rustc >/dev/null 2>&1 && command -v cargo >/dev/null 2>&1; then
    log_ok "Rust detected: $(rustc --version)"
    return 0
  fi

  ensure_homebrew || return 1

  if ! command -v rustup-init >/dev/null 2>&1; then
    log_step "Installing rustup-init via Homebrew..."
    run_cmd brew install rustup-init || return 1
  fi

  log_step "Running rustup-init (non-interactive)..."
  run_cmd rustup-init -y || return 1

  if [[ -f "$HOME/.cargo/env" ]]; then
    # shellcheck disable=SC1090
    source "$HOME/.cargo/env"
  fi

  run_cmd rustup component add rustfmt clippy || return 1

  if ! command -v rustc >/dev/null 2>&1 || ! command -v cargo >/dev/null 2>&1; then
    log_err "Rust installed but rustc/cargo not found in PATH."
    log_warn "Run: source \$HOME/.cargo/env"
    return 1
  fi

  log_ok "Rust installed: $(rustc --version)"
}

install_toolchain() {
  log_step "Checking toolchain prerequisites..."
  ensure_xcode_clt || return 1
  ensure_node || return 1
  ensure_pnpm || return 1
  ensure_rust || return 1
  log_ok "Toolchain is ready."
}

install_deps() {
  if ! command -v pnpm >/dev/null 2>&1; then
    log_err "pnpm is missing. Run: ./dev/dev.sh install-toolchain"
    return 1
  fi
  log_step "Installing project dependencies..."
  run_cmd pnpm install || return 1
  log_ok "Dependencies installed."
}

bootstrap() {
  install_toolchain || return 1
  install_deps || return 1
  log_ok "Bootstrap completed."
}

cmd_dev() {
  log_step "Starting development server..."
  run_cmd pnpm dev
}

cmd_dev_frontend() {
  log_step "Starting frontend-only dev server for web validation..."
  log_warn "This mode skips Tauri and only starts Vite."
  run_cmd pnpm dev:frontend
}

cmd_build() {
  log_step "Building project (debug)..."
  run_cmd pnpm build:dev || return 1
  (
    cd src-tauri || exit 1
    run_cmd cargo build
  ) || return 1
  log_ok "Build completed."
}

cmd_build_release() {
  local os_name
  os_name="$(uname -s)"

  if [[ "$os_name" == "Darwin" ]]; then
    log_step "Building macOS release bundles (app + dmg)..."
    run_cmd pnpm sync:app-meta || return 1
    run_cmd pnpm tauri build --bundles app,dmg || return 1
    log_ok "macOS release bundles generated: src-tauri/target/release/bundle/{macos,dmg}"
    return 0
  fi

  log_warn "Non-macOS detected (${os_name}). Building release binary only."
  run_cmd pnpm build:dev || return 1
  (
    cd src-tauri || exit 1
    run_cmd cargo build --release
  ) || return 1
  log_ok "Release binary build completed."
}

cmd_test() {
  log_step "Running frontend tests..."
  run_cmd pnpm test || return 1
  log_step "Running Rust tests..."
  (
    cd src-tauri || exit 1
    run_cmd cargo test
  ) || return 1
  log_ok "All tests passed."
}

cmd_check() {
  log_step "Running typecheck..."
  run_cmd pnpm typecheck || return 1
  log_step "Running frontend lint..."
  run_cmd pnpm lint || return 1
  log_step "Running Rust clippy..."
  (
    cd src-tauri || exit 1
    run_cmd cargo clippy -- -D warnings
  ) || return 1
  log_step "Running Rust tests..."
  (
    cd src-tauri || exit 1
    run_cmd cargo test
  ) || return 1
  log_step "Running frontend tests..."
  run_cmd pnpm test || return 1
  log_ok "All checks passed."
}

cmd_lint() {
  log_step "Running linters..."
  run_cmd pnpm lint || return 1
  (
    cd src-tauri || exit 1
    run_cmd cargo clippy -- -D warnings
  ) || return 1
  log_ok "Lint passed."
}

cmd_format() {
  log_step "Formatting code..."
  run_cmd pnpm format || return 1
  log_ok "Formatting completed."
}

cmd_clean() {
  log_step "Cleaning build artifacts..."
  rm -rf node_modules dist src-tauri/target
  log_ok "Cleaned."
}

cmd_sync_icons() {
  log_step "Regenerating icon assets..."
  run_cmd pnpm sync:icons || return 1
  log_ok "Icon assets updated."
}

cmd_deploy_web() {
  if ! command -v wrangler >/dev/null 2>&1; then
    log_err "wrangler is missing. Install: npm i -g wrangler"
    return 1
  fi

  if ! wrangler whoami >/dev/null 2>&1; then
    log_err "Cloudflare auth missing or expired. Run: wrangler login"
    return 1
  fi

  local project="${CF_PAGES_PROJECT:-$DEFAULT_PAGES_PROJECT}"
  local production_branch="${CF_PAGES_PRODUCTION_BRANCH:-$DEFAULT_PAGES_PRODUCTION_BRANCH}"
  local branch="${CF_PAGES_BRANCH:-}"

  if [[ -z "$branch" ]]; then
    branch="$(git rev-parse --abbrev-ref HEAD 2>/dev/null || true)"
  fi

  if [[ -z "$branch" || "$branch" == "HEAD" ]]; then
    log_err "Preview deploy requires a concrete branch."
    return 1
  fi

  if [[ "$branch" == "$production_branch" ]]; then
    log_err "Branch '$branch' is configured as production. Use deploy-web-production instead."
    return 1
  fi

  log_step "Building web bundle with VITE_RUNTIME_TARGET=web..."
  VITE_RUNTIME_TARGET=web run_cmd pnpm run build:dev || return 1

  if [[ ! -f "dist/index.html" ]]; then
    log_err "Missing dist/index.html after web build."
    return 1
  fi

  log_step "Deploying preview to project '$project' (branch: $branch)..."
  run_cmd wrangler pages deploy dist --project-name "$project" --branch "$branch" || return 1

  log_ok "Preview web deploy completed."
}

cmd_deploy_web_production() {
  if ! command -v wrangler >/dev/null 2>&1; then
    log_err "wrangler is missing. Install: npm i -g wrangler"
    return 1
  fi

  if ! wrangler whoami >/dev/null 2>&1; then
    log_err "Cloudflare auth missing or expired. Run: wrangler login"
    return 1
  fi

  local project="${CF_PAGES_PROJECT:-$DEFAULT_PAGES_PROJECT}"
  local production_branch="${CF_PAGES_PRODUCTION_BRANCH:-$DEFAULT_PAGES_PRODUCTION_BRANCH}"
  local current_branch
  current_branch="$(git rev-parse --abbrev-ref HEAD 2>/dev/null || true)"

  if [[ -z "$current_branch" || "$current_branch" == "HEAD" ]]; then
    log_err "Production deploy requires a checked out branch."
    return 1
  fi

  if [[ "$current_branch" != "$production_branch" ]]; then
    log_err "Production deploy must run from branch '$production_branch'. Current branch: $current_branch"
    return 1
  fi

  log_step "Building web bundle with VITE_RUNTIME_TARGET=web..."
  VITE_RUNTIME_TARGET=web run_cmd pnpm run build:dev || return 1

  if [[ ! -f "dist/index.html" ]]; then
    log_err "Missing dist/index.html after web build."
    return 1
  fi

  local commit_hash commit_message
  commit_hash="$(git rev-parse HEAD 2>/dev/null || true)"
  commit_message="$(git log -1 --pretty=%s 2>/dev/null || true)"

  log_step "Deploying production to project '$project' (branch: $production_branch)..."
  if [[ -n "$commit_hash" ]]; then
    if [[ -n "$commit_message" ]]; then
      run_cmd wrangler pages deploy dist --project-name "$project" --branch "$production_branch" --commit-hash "$commit_hash" --commit-message "$commit_message" --commit-dirty=true || return 1
    else
      run_cmd wrangler pages deploy dist --project-name "$project" --branch "$production_branch" --commit-hash "$commit_hash" --commit-dirty=true || return 1
    fi
  else
    run_cmd wrangler pages deploy dist --project-name "$project" --branch "$production_branch" --commit-dirty=true || return 1
  fi

  log_ok "Production web deploy completed."
  printf 'Production URL: https://%s.pages.dev\n' "$project"
}

cmd_doctor() {
  printf "\nSutu Environment Doctor\n"
  printf "=======================\n"
  printf "Repo: %s\n" "$PROJECT_DIR"
  printf "OS:   %s\n" "$(uname -a)"

  if xcode-select -p >/dev/null 2>&1; then
    printf "xcode-select: %s\n" "$(xcode-select -p)"
  else
    printf "xcode-select: missing\n"
  fi

  if command -v brew >/dev/null 2>&1; then
    printf "brew: %s\n" "$(brew --version | head -n 1)"
  else
    printf "brew: missing\n"
  fi

  if command -v node >/dev/null 2>&1; then
    printf "node: %s\n" "$(node -v)"
  else
    printf "node: missing\n"
  fi

  if command -v pnpm >/dev/null 2>&1; then
    printf "pnpm: %s\n" "$(pnpm -v)"
  else
    printf "pnpm: missing\n"
  fi

  if command -v rustc >/dev/null 2>&1; then
    printf "rustc: %s\n" "$(rustc --version)"
  else
    printf "rustc: missing\n"
  fi

  if command -v cargo >/dev/null 2>&1; then
    printf "cargo: %s\n" "$(cargo --version)"
  else
    printf "cargo: missing\n"
  fi

  printf "\n"
}

show_help() {
  cat <<'EOF'
Sutu Development Scripts (macOS/Linux)
======================================

Usage:
  ./dev/dev.sh                # interactive menu
  ./dev/dev.sh <command>      # command mode

Commands:
  bootstrap          Install toolchain + install project dependencies
  install            Alias of bootstrap
  install-toolchain  Install/check: Xcode CLT, node, pnpm, rust
  install-deps       Install project dependencies (pnpm install)
  dev                Start development server
  dev-frontend       Start frontend-only dev server (Vite, web validation)
  build              Build project (debug)
  build-release      Build release (macOS: app+dmg, others: binary)
  test               Run frontend + rust tests
  check              Run typecheck + lint + tests
  lint               Run linters
  format             Format code
  clean              Remove build artifacts
  sync-icons         Regenerate icon assets
  deploy-web         Build and deploy web preview to Cloudflare Pages
  deploy-web-production  Build and deploy web production to Cloudflare Pages
  doctor             Print environment status
  help               Show this help
EOF
}

dispatch() {
  local cmd="${1:-}"
  case "$cmd" in
    bootstrap|install) bootstrap ;;
    install-toolchain) install_toolchain ;;
    install-deps) install_deps ;;
    dev) cmd_dev ;;
    dev-frontend) cmd_dev_frontend ;;
    build) cmd_build ;;
    build-release) cmd_build_release ;;
    test) cmd_test ;;
    check) cmd_check ;;
    lint) cmd_lint ;;
    format) cmd_format ;;
    clean) cmd_clean ;;
    sync-icons) cmd_sync_icons ;;
    deploy-web) cmd_deploy_web ;;
    deploy-web-production) cmd_deploy_web_production ;;
    doctor) cmd_doctor ;;
    help|"") show_help ;;
    *)
      log_err "Unknown command: $cmd"
      show_help
      return 1
      ;;
  esac
}

menu_loop() {
  while true; do
    clear
    cat <<'EOF'
============================================
     Sutu Development Menu (macOS/Linux)
============================================
[1] bootstrap        Install toolchain + dependencies
[2] install-toolchain
[3] install-deps
[4] dev              Start development server
[5] dev-frontend     Start frontend-only dev server
[6] build            Build project (debug)
[7] build-release    Build release (macOS: app+dmg)
[8] test             Run tests
[9] check            Run all checks
[10] lint           Run linters
[11] format         Format code
[12] clean          Clean build artifacts
[13] sync-icons     Regenerate icon assets
[14] doctor         Environment status
[15] deploy-web     Deploy web preview
[16] deploy-web-production  Deploy web production
[0] exit
EOF
    printf "\nEnter choice [0-16]: "
    read -r choice

    local cmd=""
    case "$choice" in
      1) cmd="bootstrap" ;;
      2) cmd="install-toolchain" ;;
      3) cmd="install-deps" ;;
      4) cmd="dev" ;;
      5) cmd="dev-frontend" ;;
      6) cmd="build" ;;
      7) cmd="build-release" ;;
      8) cmd="test" ;;
      9) cmd="check" ;;
      10) cmd="lint" ;;
      11) cmd="format" ;;
      12) cmd="clean" ;;
      13) cmd="sync-icons" ;;
      14) cmd="doctor" ;;
      15) cmd="deploy-web" ;;
      16) cmd="deploy-web-production" ;;
      0) break ;;
      *)
        printf "\nInvalid choice.\n"
        pause_if_interactive
        continue
        ;;
    esac

    printf "\n"
    dispatch "$cmd"
    local ec=$?
    if [[ $ec -ne 0 ]]; then
      log_err "Action failed: ${cmd}"
    fi
    pause_if_interactive
  done
}

main() {
  if [[ $# -eq 0 ]]; then
    menu_loop
  else
    dispatch "$1"
  fi
}

main "$@"
