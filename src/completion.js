'use strict';

const BASH = `# slimout bash completion — add to ~/.bashrc: eval "$(slimout completion bash)"
_slimout() {
  local cur="\${COMP_WORDS[COMP_CWORD]}"
  local cmds="err gain init version help completion --help --version"
  local flags="--json --explain --raw --no-redact --aggressive --conservative --balanced --stats --stdin --help --dry-run --otel --preset= --context-window= --level="
  local presets="claude-code codex cursor generic"
  local levels="conservative balanced aggressive"
  if [[ $COMP_CWORD -eq 1 ]]; then COMPREPLY=( $(compgen -W "$cmds $flags" -- "$cur") ); return; fi
  case "\${COMP_WORDS[1]}" in
    err) COMPREPLY=( $(compgen -W "$flags" -- "$cur") ) ;;
    gain) COMPREPLY=( $(compgen -W "--json" -- "$cur") ) ;;
    completion) COMPREPLY=( $(compgen -W "bash zsh fish" -- "$cur") ) ;;
  esac
  # preset/level value completion
  if [[ "$cur" == --preset=* ]]; then COMPREPLY=( $(compgen -W "$presets" -- "\${cur#--preset=}") ); return; fi
  if [[ "$cur" == --level=* ]]; then COMPREPLY=( $(compgen -W "$levels" -- "\${cur#--level=}") ); return; fi
}
complete -F _slimout slimout
`;

const ZSH = `#compdef slimout\n# slimout zsh completion — add to ~/.zshrc: eval "$(slimout completion zsh)"\n_slimout() {\n  local -a cmds flags\n  cmds=('err:run with parser' 'gain:show savings' 'init:wire CLAUDE.md' 'version:print version' 'completion:print completion script')\n  flags=('--json' '--explain' '--raw' '--no-redact' '--aggressive' '--conservative' '--balanced' '--stats' '--stdin' '--dry-run' '--otel' '--preset=' '--context-window=' '--level=')\n  _arguments '1: :{_describe "command" cmds}' '*: :{_values "flag" $flags}'\n}\n_slimout\n`;

const FISH = `# slimout fish completion — slimout completion fish | source\ncomplete -c slimout -f\ncomplete -c slimout -n "__fish_use_subcommand" -a err -d "run with parser"\ncomplete -c slimout -n "__fish_use_subcommand" -a gain -d "show savings"\ncomplete -c slimout -n "__fish_use_subcommand" -a init -d "wire CLAUDE.md"\ncomplete -c slimout -n "__fish_use_subcommand" -a version -d "print version"\ncomplete -c slimout -n "__fish_use_subcommand" -a completion -d "completion script"\ncomplete -c slimout -l json -d "structured JSON output"\ncomplete -c slimout -l explain -d "per-line trace"\ncomplete -c slimout -l raw -d "write raw log"\ncomplete -c slimout -l stats -d "output statistics"\ncomplete -c slimout -l dry-run -d "show plan without running"\ncomplete -c slimout -l otel -d "emit OTel metrics"\n`;

function completionScript(shell) {
  if (shell === 'bash') return BASH;
  if (shell === 'zsh') return ZSH;
  if (shell === 'fish') return FISH;
  return null;
}

module.exports = { completionScript, BASH, ZSH, FISH };
