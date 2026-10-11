'use strict';

const BASH = `# slimout bash completion — add to ~/.bashrc: eval "$(slimout completion bash)"
_slimout() {
  local cur="\${COMP_WORDS[COMP_CWORD]}"
  local cmds="err gain init doctor preview ai version help completion --help --version"
  local flags="--json --explain --raw --no-redact --delta --safe --balanced --maximum --auto --aggressive --conservative --stats --stdin --help --dry-run --otel --preset= --context-window= --level="
  local aiFlags="--json --stdin --list --tier= --model= --max-tokens= --temperature="
  local presets="claude-code codex cursor generic"
  local levels="safe balanced maximum adaptive conservative aggressive"
  if [[ $COMP_CWORD -eq 1 ]]; then COMPREPLY=( $(compgen -W "$cmds $flags" -- "$cur") ); return; fi
  case "\${COMP_WORDS[1]}" in
    err) COMPREPLY=( $(compgen -W "$flags" -- "$cur") ) ;;
    gain) COMPREPLY=( $(compgen -W "--json" -- "$cur") ) ;;
    init) COMPREPLY=( $(compgen -W "--agents= --global --project --yes --show --uninstall --legacy" -- "$cur") ) ;;
    doctor) COMPREPLY=( $(compgen -W "--json" -- "$cur") ) ;;
    preview) COMPREPLY=( $(compgen -W "--file= --parser= --json --no-redact --safe --balanced --maximum --auto --level=" -- "$cur") ) ;;
    ai) COMPREPLY=( $(compgen -W "$aiFlags" -- "$cur") ) ;;
    completion) COMPREPLY=( $(compgen -W "bash zsh fish" -- "$cur") ) ;;
  esac
  if [[ "$cur" == --preset=* ]]; then COMPREPLY=( $(compgen -W "$presets" -- "\${cur#--preset=}") ); return; fi
  if [[ "$cur" == --level=* ]]; then COMPREPLY=( $(compgen -W "$levels" -- "\${cur#--level=}") ); return; fi
}
complete -F _slimout slimout
`;

const ZSH = `#compdef slimout\n# slimout zsh completion — add to ~/.zshrc: eval "$(slimout completion zsh)"\n_slimout() {\n  local -a cmds flags\n  cmds=('err:run with parser' 'gain:show savings' 'init:install agent integrations' 'doctor:environment and integration health' 'preview:dry compression report' 'ai:opt-in live model call' 'version:print version' 'completion:print completion script')\n  flags=('--json' '--explain' '--raw' '--no-redact' '--delta' '--safe' '--balanced' '--maximum' '--auto' '--aggressive' '--conservative' '--stats' '--stdin' '--dry-run' '--otel' '--preset=' '--context-window=' '--level=')\n  _arguments '1: :{_describe "command" cmds}' '*: :{_values "flag" $flags}'\n}\n_slimout\n`;

const FISH = `# slimout fish completion — slimout completion fish | source\ncomplete -c slimout -f\ncomplete -c slimout -n "__fish_use_subcommand" -a err -d "run with parser"\ncomplete -c slimout -n "__fish_use_subcommand" -a gain -d "show savings"\ncomplete -c slimout -n "__fish_use_subcommand" -a init -d "install agent integrations"\ncomplete -c slimout -n "__fish_use_subcommand" -a doctor -d "environment and integration health"\ncomplete -c slimout -n "__fish_use_subcommand" -a preview -d "dry compression report"\ncomplete -c slimout -n "__fish_use_subcommand" -a ai -d "opt-in live model call"\ncomplete -c slimout -n "__fish_use_subcommand" -a version -d "print version"\ncomplete -c slimout -n "__fish_use_subcommand" -a completion -d "completion script"\ncomplete -c slimout -l json -d "structured JSON output"\ncomplete -c slimout -l explain -d "per-line trace"\ncomplete -c slimout -l raw -d "write raw log"
complete -c slimout -l delta -d "emit only what changed on a repeat run"\ncomplete -c slimout -l stats -d "output statistics"\ncomplete -c slimout -l safe -d "safe measured-risk tier"\ncomplete -c slimout -l balanced -d "balanced measured-risk tier"\ncomplete -c slimout -l maximum -d "maximum compression tier"\ncomplete -c slimout -l auto -d "adaptive confidence ladder"\ncomplete -c slimout -l dry-run -d "show plan without running"\ncomplete -c slimout -l otel -d "emit OTel metrics"\n`;

function completionScript(shell) {
  if (shell === 'bash') return BASH;
  if (shell === 'zsh') return ZSH;
  if (shell === 'fish') return FISH;
  return null;
}

module.exports = { completionScript, BASH, ZSH, FISH };
