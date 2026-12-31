# Publicar na web com o Fly.io (teste)

Resultado: o sistema fica em `https://<nome-que-voce-escolher>.fly.dev` (o nosso: `https://rcinovacao.fly.dev`), com HTTPS, servidor em
São Paulo e um disco permanente para o banco, os anexos e os backups.

Custo estimado para teste: poucos dólares por mês (uma máquina pequena que desliga sozinha quando
ninguém está usando + 1 GB de disco). Confira os valores atuais em <https://fly.io/docs/about/pricing/>.

> Todos os comandos abaixo são no **Prompt de Comando (cmd)**, dentro da pasta do projeto (a que tem o
> arquivo `package.json`). Como o nome tem espaço, use aspas:
> `cd "C:\Users\user\Documents\Projetos\Rc Inovacao"`

## 1. Instalar o programa da Fly (uma vez)

```
powershell -ExecutionPolicy Bypass -Command "iwr https://fly.io/install.ps1 -useb | iex"
```

Feche e abra o cmd de novo e confira: `fly version`.

## 2. Criar a conta e entrar (uma vez)

```
fly auth signup
```

O navegador abre para criar a conta (pode usar o login do GitHub). A Fly pede um cartão de
crédito para liberar o uso. Se já tiver conta: `fly auth login`.

## 3. Escolher o nome e criar o app (uma vez)

1. Abra o arquivo `fly.toml` (na pasta do projeto) e troque `gestao-melhorias-rc` por um nome único
   seu, só letras minúsculas, números e hífen. Ele vira o endereço: `https://<nome>.fly.dev`.
2. Crie o app com esse mesmo nome:

```
fly apps create <nome>
```

Se disser que o nome já existe, escolha outro (e troque no `fly.toml` também).

## 4. Criar o disco permanente (uma vez)

```
fly volumes create dados --region gru --size 1
```

Se perguntar sobre ter só um disco, responda `y` (para teste, um basta).

## 5. Definir o administrador inicial (uma vez)

Só é usado se o banco estiver vazio (primeira subida sem importar dados). Sem `ADMIN_PASSWORD`, o
sistema **se recusa a subir** com banco vazio, para nunca ficar no ar com uma senha padrão conhecida:

```
fly secrets set ADMIN_EMAIL=seu-email@empresa.com ADMIN_PASSWORD=UmaSenhaForte123
```

## 6. Publicar

```
fly deploy
```

Leva alguns minutos na primeira vez. No fim, abra o sistema com `fly open`.

## 7. (Opcional) Levar os dados do seu notebook

Se quiser começar com o que já tem no notebook em vez de um banco vazio:

1. Abra o sistema no navegador (para a máquina estar ligada).
2. Envie o banco com o nome `app-import.db`:

```
fly ssh sftp shell
put data\app.db /data/app-import.db
exit
```

3. Reinicie: `fly apps restart <nome>`

Na subida, o sistema troca o banco pelo importado e guarda o anterior em `/data/backups/`. Os
usuários e senhas passam a ser os do notebook.

> Anexos de solicitações ficam em `data\uploads\` no notebook. Se você tiver anexos e quiser levá-los,
> me avise que eu passo o procedimento (são vários arquivos).

## Atualizar depois de mudanças

Ninguém publica pelo próprio computador. O caminho é sempre este:

1. **Pedido de mudança (pull request).** Toda mudança começa aqui e nada vai ao ar ainda.
2. **Verificações automáticas** (`.github/workflows/verificacoes.yml`), que aparecem no próprio pedido:

   | Verificação | O que confere |
   |---|---|
   | Tipos, testes e compilação | O código está coerente, as regras de negócio funcionam e o sistema compila |
   | Senhas no código | Nenhuma senha ou chave no código nem no histórico (Gitleaks) |
   | Bibliotecas vulneráveis | Nenhuma falha crítica ou alta em biblioteca de produção (`npm audit`) |
   | Imagem Docker ligada | A imagem sobe com banco vazio, `/api/health` responde, o login funciona e `/mcp` recusa chamada sem token |
   | **Tudo verificado** | Resumo: só fica verde se todas as outras passaram |

3. **Sua aprovação:** é o clique em **Merge**. Com a trava do branch ligada, o botão só libera com
   "Tudo verificado" em verde. Sem a trava, o GitHub deixa clicar mesmo em vermelho, mas o passo 4 ainda
   impede a publicação.
4. **Publicação** (`.github/workflows/main.yml`): ao entrar no branch principal (`main`), tudo é verificado de novo
   e só então a versão vai para `https://rcinovacao.fly.dev`, sem comando manual.

As publicações acontecem uma por vez. Se várias esperarem, a mais recente é a que segue, porque já contém
as anteriores. Acompanhe em GitHub → aba **Actions**.

O banco e os anexos ficam no disco permanente e não são substituídos na publicação.

Para manter a cópia do seu computador atualizada (para rodar localmente), dentro da pasta do projeto:

```
git pull
npm install
```

O branch principal se chamava `claude/new-session-mrblk1`. Se a sua cópia é de antes da troca para `main`,
rode isto **uma vez** antes do `git pull`:

```
git branch -m claude/new-session-mrblk1 main
git fetch origin
git branch -u origin/main main
git remote set-head origin -a
```

### Se a publicação falhar

- **Uma verificação falhou:** nada é publicado e a versão anterior nem é tocada.
- **A versão nova não ligou ou não respondeu:** o fluxo recoloca a versão anterior. Pode haver alguns
  minutos fora do ar, porque existe uma única máquina e ela é atualizada no lugar.
- **O aviso:** o GitHub abre uma *issue* atribuída a você, "Publicação não concluída", dizendo o que ficou
  no ar e com o link dos detalhes. Ela chega por e-mail conforme as suas notificações do GitHub.

### Voltar atrás

Quando a versão publicada funciona, mas a mudança não agradou:

1. No GitHub, abra o pull request que trouxe a mudança e clique em **Revert**.
2. O GitHub cria um pedido novo que desfaz a mudança. Espere "Tudo verificado" e clique em **Merge**.

Em emergência, com o sistema fora do ar, no cmd dentro da pasta do projeto:

```
fly releases --image
fly deploy --image <endereço da imagem anterior que apareceu na lista>
```

Voltar o código **não desfaz mudanças na estrutura do banco** feitas pela versão nova. Se uma mudança dessas
der problema, use uma cópia da seção Backups.

### Alerta de biblioteca vulnerável

Uma falha descoberta hoje pode bloquear um pedido que não tem nada a ver com ela. Na ordem:

1. Atualize: `npm audit fix`, rode os testes e envie junto no pedido.
2. Só se não houver correção, registre uma exceção em `seguranca/excecoes-npm-audit.json`:

```json
[
  {
    "alerta": "GHSA-xxxx-xxxx-xxxx",
    "pacote": "nome-do-pacote",
    "justificativa": "Por que não nos afeta e o que falta para corrigir.",
    "prazo": "AAAA-MM-DD"
  }
]
```

Os quatro campos são obrigatórios. Depois do prazo, o alerta volta a bloquear. Alertas moderados, baixos
ou só de ferramentas de desenvolvimento aparecem como aviso e não bloqueiam.

Para conferir no seu computador: `npm run verificar:bibliotecas`.

### Se a busca de senhas acusar algo

Se for uma senha de verdade, **troque a senha primeiro**: apagar do código não basta, ela continua no
histórico. Se for engano, copie a linha "Fingerprint" do resultado para `.gitleaksignore`, com o motivo.

## Backups

- O próprio sistema faz uma cópia do banco por dia em `/data/backups/` e mantém as 7 mais recentes.
- Para baixar uma cópia para o seu computador:

```
fly ssh sftp get /data/backups/app-AAAA-MM-DD.db
```

## Comandos úteis

| Para | Comando |
|---|---|
| Abrir o sistema | `fly open` |
| Ver se está rodando | `fly status` |
| Ver o que está acontecendo (erros etc.) | `fly logs` |
| Reiniciar | `fly apps restart <nome>` |

## Observações

- A máquina **desliga sozinha** quando ninguém acessa e **liga no próximo acesso**: o primeiro
  acesso depois de um tempo parado demora alguns segundos. Isso reduz o custo.
- Troque a senha do administrador em **Administração → Usuários** e desative usuários de teste antes
  de chamar outras pessoas.
- Ainda não há "esqueci minha senha": o administrador define a senha inicial de cada pessoa.
