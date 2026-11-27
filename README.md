# Taskspace

Tasks paralelas com agentes: cada task é uma **cópia isolada do workspace** (um worktree por repo editável, os outros repos como contexto somente leitura), com o **status de cada sessão do Claude** ao vivo.

Funciona com o [Claude Code](https://docs.claude.com/en/docs/claude-code) (extensão do VS Code ou CLI) em macOS. Recursos: criar/promover/remover tasks, status ao vivo das sessões, trazer arquivos do working tree da main, diff, PRs ligados entre si, finalização e atualização da branch padrão de todos os repos.

## Como funciona

- `taskspace create` gera `~/<pasta-dos-repos>.tasks/<task>/` com:
  - um worktree por repo editável (branch `task/<task>`), com seus arquivos pessoais (`CLAUDE.md`, `.gitignore`, `.claude/`, `.env*`) e as dependências (`vendor/`, `node_modules/`) clonadas via APFS (`cp -c`, não ocupa espaço extra);
  - `CLAUDE.md` da task (o Claude carrega por ser pasta-pai do worktree) explicando o que é editável e o que é contexto;
  - `<task>.code-workspace` com as mesmas pastas do seu workspace: editáveis apontando para os worktrees (✏️) e o resto para os checkouts principais (👁).
- Hooks do Claude Code (`~/.claude/settings.json`) gravam o estado de cada sessão em `~/.taskspace/sessions/` e bloqueiam edições em repos de contexto ou no checkout principal de um repo editável.

## Comandos

```sh
alias taskspace="node <pasta-deste-repo>/dist/cli.js"

taskspace create "<nome>" --from <arquivo.code-workspace> --edit repoA,repoB
taskspace promote <task> <repo>      # repo de contexto vira editável
taskspace status --watch             # painel ao vivo no terminal
taskspace check <task>               # commits e arquivos pendentes por repo
taskspace diff <task> [--repo r]     # arquivos alterados desde a base
taskspace prs <task>                 # estado dos PRs (gh)
taskspace pr <task> [--title t] [--draft]   # push + um PR por repo, citando uns aos outros
taskspace finish <task>              # PRs mergeados → remove worktrees e branches locais
taskspace remove <task> [--delete-branches] [--force]
taskspace sync-main [pasta | --from <ws>] [--dry-run] [--branch b]   # branch padrão + pull --ff-only em cada repo
taskspace hooks install|uninstall|status
```

## Na extensão

- Painel **Taskspace** (barra lateral): `+` cria uma task a partir das pastas do workspace atual;
  o ícone de sincronizar atualiza a branch padrão de todos os repos (simula antes e pede confirmação).
- Clique direito na task: abrir janela, promover repo, ver alterações, criar PRs, finalizar, remover.
- Clique num repo editável abre o diff dele; o ícone do GitHub abre o PR.
- Requer `gh auth login` para PRs.

## Onde ficam as coisas

- `~/.taskspace/`: estado das sessões, índice das tasks, hook instalado (`bin/hook.js`).
- `~/.claude/settings.json`: os hooks do Taskspace (marcados com `--taskspace-hook`); um backup por dia em `settings.json.taskspace-backup-AAAA-MM-DD`.
- Arquivos pessoais novos ou não rastreados que vão para uma task ficam escondidos do git via `.git/info/exclude` (vale para a main também, enquanto a task existir) num bloco marcado com o nome da task, removido junto com ela.

## Desenvolvimento

```sh
npm install
npm run check    # typecheck + build (dist/extension.js, dist/cli.js, dist/hook.js)
```
