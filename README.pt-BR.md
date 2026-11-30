# Taskspace

**Rode várias tasks de IA em paralelo sem uma atrapalhar a outra.**

Cada task é uma cópia isolada do seu workspace: os repos que ela altera ganham um git worktree e uma branch `task/<nome>`, os outros repos ficam como contexto só leitura, e cada sessão do Claude Code mostra o status ao vivo na barra lateral.

[English](README.md)

> O Taskspace é um projeto open source independente. Funciona com o [Claude Code](https://docs.claude.com/en/docs/claude-code), mas não é afiliado nem endossado pela Anthropic.

## Recursos

- **Tasks em vários repos.** Crie uma task a partir das pastas abertas no VS Code: um repo, uma pasta pai com os seus repos dentro, ou um workspace multi-root. Com uma pasta pai, o Claude da task continua recebendo o `CLAUDE.md` dela e sabe onde estão os arquivos compartilhados (`docker-compose.yml`, docs...). Escolha os repos que ela vai alterar: ✏️ os editáveis ganham um worktree, 👁 os de contexto ficam como estão, para o agente continuar vendo o sistema todo. Cada task abre na própria janela.
- **Seu ambiente vai junto.** Arquivos pessoais (`.env`, `.claude/`, `CLAUDE.md` local...) são copiados para cada worktree e ficam fora dos commits da task. As dependências (`node_modules`, `vendor`) também, com clone copy-on-write quando o disco suporta (APFS, Btrfs, XFS).
- **Status ao vivo das sessões.** Veja qual sessão do Claude está 🔵 trabalhando, 🟡 precisa de você (permissão, pergunta, aprovar plano), ✅ pronta ou 🔴 com erro. A barra de status conta quem precisa de você, e você recebe um aviso quando uma sessão para, mesmo com o VS Code em segundo plano. O aviso diz onde a sessão está (`alwaysfit › api`, ou a task), e clicar nele traz a janela dessa sessão; no macOS, o sistema pergunta uma vez se o Taskspace pode enviar notificações.
- **Bloqueio de edição.** O Claude não consegue editar repos de contexto, o checkout principal de um repo editável nem os arquivos compartilhados da pasta pai, e recebe o caminho certo no worktree.
- **Trazer arquivos da main.** Precisa de algo não commitado do checkout principal? Escolha os arquivos: o Taskspace aplica só a sua alteração (com merge de 3 vias se a main andou) ou copia não rastreados e ignorados.
- **Revisar e entregar.** Veja o que a task mudou no editor de alterações do VS Code, abra um PR por repo com os PRs ligados entre si, e **Finalize** a task depois do merge para limpar worktrees e branches. Nada com trabalho pendente é apagado sem uma escolha explícita.
- **Main sempre atualizada.** Um clique troca para a branch padrão e dá fast-forward em todos os repos de uma vez (ligue `taskspace.syncMain.confirm` para ver uma simulação antes). Repos com o Claude no meio de um turno, ou onde uma alteração sem commit entraria em conflito, são pulados; o resumo mostra há quanto tempo cada sessão está sem atividade e oferece **Atualizar pulados…** para uma sessão travada.

## Requisitos

- VS Code 1.95 ou mais novo, Git 2.25 ou mais novo.
- [Claude Code](https://docs.claude.com/en/docs/claude-code) (extensão do VS Code ou CLI) para o status das sessões e o bloqueio de edição.
- Node.js no Windows (os hooks de status rodam com ele). No macOS e no Linux é usado quando estiver instalado.
- [GitHub CLI](https://cli.github.com) (`gh auth login`) só para criar PRs e finalizar tasks.

Funciona em macOS, Linux e Windows, e em janelas remotas (SSH, WSL, containers), rodando junto dos seus repositórios.

## Primeiros passos

1. Abra os seus repositórios no VS Code (um repo só, a pasta que contém os repos, ou um workspace multi-root).
2. Abra a view **Taskspace** na barra de atividades e aceite instalar os hooks do Claude Code (ou rode **Taskspace: Instalar os hooks do Claude Code**).
3. Clique em **+** para criar uma task: dê um nome, marque os repos que ela vai alterar e escolha as mudanças locais que vão junto.
4. A task abre numa janela nova. Abra o Claude lá e vá fazer outra coisa; o Taskspace avisa quando ele precisar de você.
5. Quando estiver pronto: botão direito na task → **Ver alterações** → **Criar PRs**. Depois do merge → **Finalizar**.

O guia **Primeiros passos** (`?` na view do Taskspace) mostra os mesmos passos dentro do VS Code.

## O que o Taskspace muda na sua máquina

- `~/.taskspace/`: status das sessões, índice das tasks e o hook instalado. No macOS também `bin/Taskspace.app`, um app pequeno que só mostra as notificações do Taskspace (para o clique abrir a janela certa do VS Code).
- `~/.claude/settings.json`: os hooks do Taskspace (marcados com `--taskspace-hook`), só com a sua permissão. Um backup por dia em `settings.json.taskspace-backup-AAAA-MM-DD`. **Taskspace: Remover os hooks do Claude Code** tira tudo.
- `<repos>.tasks/<task>/`: a pasta de cada task, ao lado dos seus repos por padrão (`taskspace.tasksRoot` muda isso).
- `.git/info/exclude` dos repos: um bloco com o nome da task esconde do git os arquivos pessoais dela enquanto a task existir, e sai junto com ela.

O Taskspace não tem servidor e não envia nada para lugar nenhum; só o `git` e o `gh`, que você já usa, falam com os seus remotes.

## Configurações e idioma

O botão ⚙ no topo da view do Taskspace abre as **configurações rápidas**: idioma, avisos, hooks, dependências, pasta das tasks e mais, cada uma mudada com um clique. O idioma do painel e das mensagens segue o do VS Code por padrão; troque por ali para English ou Português (Brasil).

## Linha de comando

Tudo também funciona pelo terminal: `node <este-repo>/dist/cli.js --help`.

## Publicando uma versão

Uma tag `vX.Y.Z` enviada ao GitHub dispara `.github/workflows/release.yml`: ele confere a versão, roda os testes, publica no Marketplace (e no Open VSX, se ativado) e cria um Release com o `.vsix`. Sem tokens guardados: a publicação usa OIDC (Trusted Publishing).

```sh
# acrescente uma seção "## X.Y.Z" no CHANGELOG.md e faça commit, depois:
npm version patch        # ou minor / major: sobe a versão, faz commit e cria a tag vX.Y.Z
git push --follow-tags
```

## Licença

[MIT](LICENSE)
