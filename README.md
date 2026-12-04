# Garage Drive

**Seu próprio Google Drive open-source, leve e auto-hospedado para [Garage S3](https://garagehq.deuxfleurs.fr/).**

Construído em **HTML, CSS e JavaScript puro** com uma ponte Node.js **zero-dependências** (`node_modules` = 0). Permite navegar por todos os seus buckets S3, agrupar arquivos automaticamente por **projetos**, assistir vídeos com streaming (`Range`) e **capas/miniaturas automáticas via `ffmpeg`**, enviar arquivos grandes sem bater no limite de 100 MB do Cloudflare Tunnel (upload multipart em blocos de 20 MB) e compartilhar arquivos privados com links curtos (`/s/:code`) ou temporários (24h).

📖 **Novo:** consulte o [**Manual Completo de Uso (`MANUAL.md`)**](MANUAL.md) com todos os atalhos e fluxos da v2.0.

---

## Principais recursos (v2.5)

- **Prompt para IA (chave de API por pessoa):** cada pessoa gera uma chave presa à própria pasta e um prompt pronto para o Claude Code/Codex criar uma skill que envia arquivos organizados (projeto/mês/tipo) e faz backups conferidos. A chave só lista, envia, cria pastas e baixa — nunca apaga, move ou compartilha.
- **Compartilhar com pessoas: arquivo, pasta ou bucket:** um arquivo só (exatamente aquele), uma pasta com subpastas ou, pelo admin, um bucket inteiro — com leitura ou edição.
- **Painel do time, e-mail e avisos diretos:** o admin vê quanto espaço cada pessoa ocupa, os arquivos recentes e os status de revisão por membro, cadastra pessoas com convite por e-mail e envia avisos por e-mail (template com prévia do arquivo e link direto) e push.
- **Prévias e edição no navegador:** Markdown renderizado, Word (`.docx`) e planilhas (`.xlsx`, `.xls`, `.ods`, `.csv`) no painel lateral; editor para `.md`, `.txt`, `.csv`, `.json` e código, com prévia ao vivo do Markdown e proteção contra edição simultânea.
- **Google Picker, YouTube, Gemini e Firebase:** escolha arquivos pelo seletor oficial do Google, publique vídeos no YouTube direto do servidor, gere resumo e etiquetas com IA e receba notificações push.
- **Entrar com Google + sincronização com o Google Drive:** login pelo Gmail na tela de entrada e, no menu da conta, conexão somente leitura com o Google Drive para copiar pastas (com subpastas) para o seu espaço, de forma incremental e automática. Documentos, Planilhas e Apresentações do Google viram `.docx`, `.xlsx` e `.pptx`.
- **Modo Review & Aprovação estilo *Frame.io*:** comente no **segundo exato do vídeo** (`00:14`) com auto-pause e marcadores clicáveis na timeline, aprove ou peça ajustes em 1 clique (`✓ Aprovado` / `🛠️ Pedir Ajuste`) direto nos links públicos `/s/:code` ou no painel, filtre criativos por status de aprovação e gere em 1 clique um **Briefing/Prompt em Markdown** pronto para agentes de IA ou editores.
- **Todos os buckets em um só lugar + Projetos agrupados:** visão consolidada de espaço ocupado, contagem de objetos e agrupamento inteligente por projetos (via `projects.json` + detecção automática por prefixo).
- **Seleção em Lote + Streaming `.zip` sem disco:** checkboxes, `Shift+Clique` e `⌘A`, barra de ações em massa (**Mover em lote**, **Excluir em lote**, **Copiar todos os links**) e **Download em `.zip` via streaming direto** de qualquer pasta, projeto ou seleção de arquivos (zero uso de disco temporário no servidor).
- **Links Curtos de Entrega & Recebimento (`/s/:code`):** páginas públicas limpas com escolha de validade (`1h`, `24h`, `7d`, `30d`, `permanente`) para compartilhar um arquivo, pasta ou coleção (com player de vídeo e download `.zip`) — além de **Links de Recebimento (Drop Request)** para terceiros enviarem arquivos grandes direto para uma pasta sua sem ter acesso ao restante do Drive.
- **Upload em 2º Plano + `⌘V` + Drag & Drop Recursivo de Pastas:** bandeja flutuante no canto inferior direito com envios paralelos enquanto você navega, suporte completo a árvore de subpastas via Drag & Drop, upload multipart em blocos de 20 MB (compatível com Cloudflare Free) e atalho **`⌘V` / `Ctrl+V`** (cola print ou arquivo, envia e já copia o link curto para o clipboard).
- **Deep Links na URL + Navegação por Setas + `⌘K` Command Palette:** URL sincronizada com a pasta/projeto atual (F5 e Voltar/Avançar funcionam), setas `←`/`→` para revisar vídeos/imagens em sequência na gaveta lateral e Spotlight `⌘K` para pular para qualquer pasta, projeto, arquivo ou ação.
- **Inspetor de Backups Compactados (`.zip`, `.tar.zst`, `.tar.gz`, `.tar`):** navegue na árvore interna de arquivos (via HTTP Range para `.zip` e stream para `.tar*`) e extraia **apenas 1 arquivo específico** em segundos sem precisar baixar backups de vários GB.
- **Miniaturas e capas de vídeo automáticas:** busca capa irmã na pasta (`capa.jpg`), metadado embutido (`attached_pic`) ou quadro via `ffmpeg` com cache em disco.
- **Segurança em primeiro lugar:** zero credenciais no navegador ou no Git; login próprio com contas por usuário (sessão em cookie HttpOnly, senhas com scrypt, limite de tentativas e bloqueio de CSRF), com `/s/` liberado apenas para entregas validadas por token; antes da v2.4 era Basic Auth embutida.

---

## Arquitetura

```text
Navegador (https://drive.seu-dominio.com)
   │
   ▼ Cloudflare Tunnel / Reverse Proxy HTTPS
Nginx (127.0.0.1:3913 — proxy_request_buffering off; login feito pelo próprio Garage Drive)
   │
   ▼
Garage Drive (server.mjs em 127.0.0.1:3912 — Node.js puro + FFmpeg)
   │  ├── Loopback rápido (http://127.0.0.1:3900) para listar, streaming, upload e thumbs
   │  └── Assina links 24h com GARAGE_PUBLIC_ENDPOINT (https://s3.seu-dominio.com)
   ▼
Garage S3 (127.0.0.1:3900 — dados no disco/HD externo)
```

---

## Parte 1 — Instalando o Garage S3 do zero (Ubuntu / Debian)

> Se você já tem o Garage rodando, pule para a **Parte 2**.

### 1.1 Instalar binário oficial do Garage e dependências
```bash
sudo apt-get update
sudo apt-get install -y curl openssl nginx apache2-utils ffmpeg git

# Baixe a versão mais recente do Garage para sua arquitetura (x86_64 ou aarch64)
ARCH=$(uname -m)
GARAGE_VER="v2.3.0"
curl -fsSL "https://garagehq.deuxfleurs.fr/_releases/${GARAGE_VER}/${ARCH}-unknown-linux-musl/garage" -o /tmp/garage
sudo install -m 0755 /tmp/garage /usr/local/bin/garage
rm -f /tmp/garage
garage --version
```

### 1.2 Criar usuário, pastas e segredos
```bash
sudo useradd --system --no-create-home --shell /usr/sbin/nologin garage
sudo mkdir -p /etc/garage /var/lib/garage/meta /mnt/storage/garage/data

openssl rand -hex 32 | sudo tee /etc/garage/rpc_secret >/dev/null
openssl rand -base64 32 | sudo tee /etc/garage/admin_token >/dev/null
openssl rand -base64 32 | sudo tee /etc/garage/metrics_token >/dev/null

sudo chown -R garage:garage /etc/garage /var/lib/garage /mnt/storage/garage
sudo chmod 600 /etc/garage/*
```
*(Substitua `/mnt/storage/garage/data` pelo ponto de montagem do seu disco/HD externo.)*

### 1.3 Criar `/etc/garage.toml` e serviço `systemd`
Use [deploy/garage.toml.example](deploy/garage.toml.example) como base e salve em `/etc/garage.toml` (ajustando `data_dir` e `root_domain`). Em seguida crie `/etc/systemd/system/garage.service`:

```ini
[Unit]
Description=Garage S3-compatible object storage daemon
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=garage
Group=garage
Environment=RUST_LOG=garage=info
ExecStart=/usr/local/bin/garage server
Restart=on-failure
RestartSec=5s
LimitNOFILE=42000
NoNewPrivileges=true
ProtectHome=true
ProtectSystem=full
ReadWritePaths=/var/lib/garage /mnt/storage/garage

[Install]
WantedBy=multi-user.target
```

Ative o serviço e inicialize o layout do cluster:
```bash
sudo systemctl daemon-reload
sudo systemctl enable --now garage.service
sudo garage status

# Pegue o NODE_ID exibido em `garage status` e atribua a capacidade do seu disco (ex.: 500G):
NODE_ID=$(sudo garage status | awk '/^[0-9a-f]{16}/{print $1; exit}')
sudo garage layout assign -z dc1 -c 500G "$NODE_ID"
sudo garage layout apply --version 1
```

### 1.4 Criar o primeiro bucket e a chave dedicada para o Garage Drive
```bash
sudo garage bucket create meus-arquivos
sudo garage key create garage-drive-key
sudo garage key allow --create-bucket garage-drive-key
sudo garage bucket allow --read --write meus-arquivos --key garage-drive-key
```
> **Importante:** guarde o `Key ID` e a `Secret key` exibidos pelo comando `garage key create` — você vai usá-los apenas no arquivo `.env` (`chmod 600`), **nunca** no Git.

---

## Parte 2 — Instalando o Garage Drive no servidor

### 2.1 Instalar Node.js 22+ (se ainda não tiver)
```bash
node -v || (curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt-get install -y nodejs)
```

### 2.2 Clonar o projeto e configurar credenciais (fora do Git)
```bash
sudo git clone https://github.com/rogerin/garage-drive.git /opt/garage-drive
sudo mkdir -p /etc/garage-drive /var/cache/garage-drive-thumbs
sudo cp /opt/garage-drive/.env.example /etc/garage-drive/garage-drive.env
sudo cp /opt/garage-drive/projects.example.json /etc/garage-drive/projects.json
sudo chown -R garage:garage /etc/garage-drive /var/cache/garage-drive-thumbs
sudo chmod 600 /etc/garage-drive/garage-drive.env
```

Edite `/etc/garage-drive/garage-drive.env` com suas chaves reais do Garage:
```bash
sudo nano /etc/garage-drive/garage-drive.env
```
Principais variáveis:
- `GARAGE_ENDPOINT=http://127.0.0.1:3900` *(acesso ultrarrápido via loopback no servidor)*
- `GARAGE_PUBLIC_ENDPOINT=https://s3.seu-dominio.com` *(usado apenas ao gerar links temporários 24h)*
- `GARAGE_ACCESS_KEY_ID` e `GARAGE_SECRET_ACCESS_KEY` *(da chave `garage-drive-key`)*
- `PROJECTS_CONFIG_PATH=/etc/garage-drive/projects.json`
- `DRIVE_THUMB_CACHE_DIR=/var/cache/garage-drive-thumbs`

### 2.3 Ativar como serviço `systemd`
```bash
sudo cp /opt/garage-drive/deploy/garage-drive.service /etc/systemd/system/garage-drive.service
sudo systemctl daemon-reload
sudo systemctl enable --now garage-drive.service
sudo systemctl status garage-drive.service
curl -fsS http://127.0.0.1:3912/api/health
```

---

## Parte 3 — Expor com domínio seguro (Nginx + Cloudflare Tunnel)

> **v2.4:** o acesso é feito pela tela `/login` do próprio Garage Drive. Defina `DRIVE_ADMIN_USER` e `DRIVE_ADMIN_PASS` no `.env` antes do 1º start (o admin é criado e a senha vira hash em `users.json`). **Não** coloque `auth_basic` no Nginx — ele bloquearia a tela de login. Veja a seção *Usuários, Meu Espaço e Compartilhamento*.

### 3.1 Configurar Nginx (sem auth_basic)
```bash
sudo htpasswd -c /etc/nginx/htpasswd_drive seu_usuario
sudo chown root:www-data /etc/nginx/htpasswd_drive
sudo chmod 640 /etc/nginx/htpasswd_drive

sudo cp /opt/garage-drive/deploy/nginx-drive.conf /etc/nginx/sites-available/garage-drive
# Edite server_name para o seu domínio (ex.: drive.seu-dominio.com)
sudo nano /etc/nginx/sites-available/garage-drive

sudo ln -sf /etc/nginx/sites-available/garage-drive /etc/nginx/sites-enabled/garage-drive
sudo nginx -t && sudo systemctl reload nginx
```

### 3.2 Publicar via Cloudflare Tunnel
Adicione a rota no `/etc/cloudflared/config.yml` **antes** da linha final `- service: http_status:404`:
```yaml
  - hostname: s3.seu-dominio.com
    service: http://127.0.0.1:3900
  - hostname: drive.seu-dominio.com
    service: http://127.0.0.1:3913
```

Crie o registro DNS no Cloudflare e reinicie o túnel:
```bash
sudo cloudflared tunnel route dns <SEU_TUNNEL_ID> drive.seu-dominio.com
sudo systemctl restart cloudflared
```

Pronto! Acesse `https://drive.seu-dominio.com`, entre com o administrador definido no `.env` e cadastre as demais pessoas em **Gerenciar usuários**.

## Usuários, Meu Espaço e Compartilhamento (v2.4)

- **Tela de login própria** (`/login`): animação à esquerda, acesso à direita, aba **Criar conta**. Entra com usuário ou e-mail (`DRIVE_ADMIN_EMAIL` define o e-mail do admin).
- **Cadastro público** controlado por `DRIVE_SIGNUP_MODE`: `approval` (padrão: a conta fica pendente até o admin aprovar), `open` (entra direto) ou `closed` (só o admin cria).
- **Administrador:** vê todos os buckets e projetos, aprova, desativa, promove, redefine senha e remove usuários pelo menu do avatar → *Gerenciar usuários*.
- **Usuário comum:** vê apenas o **próprio espaço** (`s3://drive-users/<usuario>/`, configurável em `DRIVE_USERS_BUCKET`) e as pastas que compartilharam com ele. O servidor valida a permissão em todas as rotas (leitura, upload, mover, excluir, zip, links `/s/`, review e inspetor de backups).
- **Compartilhar com pessoas:** em qualquer pasta do seu espaço, botão *Compartilhar com pessoas* → escolha quem e se a pessoa **pode ver e baixar** ou **pode editar e enviar**. Quem recebe vê a pasta em *Compartilhados comigo*, sem sair do próprio ambiente. Quem recebeu não pode repassar a pasta.
- Estado salvo em `DRIVE_DATA_DIR`: `users.json`, `sessions.json` (só o hash do token) e `grants.json`, todos com `chmod 600`.
- Favoritos e árvore expandida ficam separados por usuário no navegador.

## Entrar com Google e sincronizar com o Google Drive (v2.5)

1. No [Google Cloud Console](https://console.cloud.google.com/), no seu projeto:
   - **APIs e serviços → Biblioteca:** ative a **Google Drive API**.
   - **Tela de permissão OAuth:** tipo *Externo*, com nome do app, e-mail de suporte e o domínio do Drive. Inclua os escopos `openid`, `email`, `profile` e `.../auth/drive.readonly`.
   - **Credenciais → Criar credenciais → ID do cliente OAuth → Aplicativo da Web.** Em *URIs de redirecionamento autorizados*, cadastre `https://drive.seu-dominio.com/api/auth/google/callback`. Um cliente do tipo *Computador* (*installed*) não serve, porque só aceita `http://localhost`.
2. Coloque `GOOGLE_CLIENT_ID` e `GOOGLE_CLIENT_SECRET` no `.env` do servidor e reinicie o serviço. O botão **Entrar com Google** aparece sozinho na tela de login.
3. **Como as contas se ligam:**
   - Entrar com Google acha a conta pelo ID do Google.
   - Se não achar, procura um e-mail *confirmado*: o do admin no `.env` ou um cadastrado pelo admin.
   - Se também não achar, cria uma conta nova, que segue o `DRIVE_SIGNUP_MODE`.
   - Um e-mail digitado no cadastro público não se liga sozinho, porque isso deixaria alguém sequestrar a conta. A pessoa entra com a senha e conecta o Google pelo menu da conta.
4. **Sincronização:**
   - No menu do avatar, abra **Google Drive → Conectar**, escolha a pasta e o destino.
   - A cópia vai em uma direção só (Google Drive → Garage) e é incremental: pula o que não mudou.
   - Arquivos grandes são enviados em multipart de 20 MB, sem passar pelo disco.
   - Nada é apagado de nenhum lado.
   - Roda automaticamente a cada `GOOGLE_SYNC_MINUTES` e também pelo botão *Sincronizar agora*.
   - Os refresh tokens ficam cifrados (AES-256-GCM) em `DRIVE_DATA_DIR/google.json`.
5. **Publicação do app no Google:**
   - Em *Teste*, só os usuários de teste cadastrados conseguem entrar, e a conexão com o Drive expira a cada 7 dias.
   - Em *Produção* sem verificação, o Google mostra o aviso de "app não verificado" e aceita até 100 usuários. O login simples (`openid email profile`) não precisa de verificação.
   - O `drive.readonly` é um escopo restrito: liberar para o público geral exige a verificação do Google.

## Picker, YouTube, Gemini, Firebase e E-mail (v2.5)

Cada integração liga sozinha quando suas variáveis estão no `.env` (veja `.env.example`). Sem elas, o botão correspondente simplesmente não aparece.

- **Google Picker** (`GOOGLE_PICKER_API_KEY`): no painel *Google Drive e YouTube → Nova sincronização*, o botão *Escolher com o Google Picker* abre o seletor oficial. Escolher uma pasta cria uma sincronização; escolher arquivos ou várias pastas faz uma importação única.
- **YouTube** (YouTube Data API v3 ativa no mesmo projeto):
  - A pessoa conecta o canal no painel. Depois, abre um vídeo e usa *Publicar no YouTube*.
  - O upload sai do servidor direto do bucket, em stream e sem passar pelo disco.
  - A cota padrão permite cerca de 6 envios por dia.
  - Projetos sem a auditoria da API do YouTube têm os vídeos travados como privados.
- **Gemini** (`GEMINI_API_KEY`):
  - O botão *Resumo com IA* no painel do arquivo gera resumo, etiquetas e um nome sugerido. Para vídeos, também sugere título e descrição do YouTube.
  - Lê imagens, PDFs, textos, áudios e vídeos curtos de até `GEMINI_MAX_BYTES`.
  - O resultado fica em cache por ETag em `ai.json`, e cada pessoa tem limite de 30 resumos por hora.
- **Firebase Cloud Messaging** (`FIREBASE_WEB_CONFIG`, `FIREBASE_VAPID_KEY`, `FIREBASE_SERVICE_ACCOUNT`):
  - *Ativar notificações* no menu da conta registra o navegador.
  - Avisos enviados: pasta compartilhada, cadastro pendente para os admins, aprovação/ajuste/comentário em links `/s/` (no máximo 1 aviso a cada 2 min por link), sincronização e YouTube.
  - O servidor assina o JWT da conta de serviço sozinho, sem SDK.
- **E-mail (SMTP)** (`SMTP_*` ou o painel *Configurar e-mail*):
  - Os mesmos avisos chegam por e-mail, em um template com a marca, prévia do arquivo (imagem inline ou trecho do texto) e link direto para abrir o arquivo.
  - Também saem por e-mail o convite com usuário e senha ao cadastrar alguém e o aviso de "acesso aprovado".
  - A senha salva no painel fica cifrada em `settings.json`.
  - Cada pessoa pode desligar os avisos automáticos, mas avisos diretos do admin chegam sempre.
- **Chaves de API para IA** (`/api/agent/*`, `Authorization: Bearer gdk_...`):
  - Cada pessoa gera a chave no menu *✦ Prompt para IA*.
  - O servidor guarda só o hash da chave (`api-tokens.json`), e cada pessoa pode ter até 10.
  - A chave fica presa a uma pasta, mesmo que a dona seja admin.
  - Só funciona nas rotas `whoami`, `files`, `upload`, `folder`, `multipart` e `object` (download). Qualquer outra rota responde 403.
  - Chaves inválidas entram no mesmo limite de tentativas do login.
- **Painel do time** (admin): espaço e arquivos por pessoa, status de revisão, pastas compartilhadas e recebidas, Google e push conectados, últimos arquivos e botão *Notificar* (e-mail e/ou push, com arquivo anexado como link e prévia).

---

## Rodando localmente no Mac ou Linux (opcional)

```bash
git clone https://github.com/rogerin/garage-drive.git
cd garage-drive
cp .env.example .env
# Preencha GARAGE_ENDPOINT=https://s3.seu-dominio.com, GARAGE_ACCESS_KEY_ID e GARAGE_SECRET_ACCESS_KEY
chmod 600 .env
node server.mjs
# Abra http://127.0.0.1:4390
```

---

## Personalizando Projetos (`projects.json`) e Marca

- **Agrupamento de projetos:** edite `projects.json` (veja [projects.example.json](projects.example.json)) para combinar buckets e prefixos sob um mesmo projeto. Qualquer pasta nova fora das regras é agrupada automaticamente.
- **Logo e nome próprios:** defina `DRIVE_APP_NAME`, `DRIVE_BRAND_SUBTITLE` e `DRIVE_LOGO_DARK_PATH=/caminho/sua-logo-fundo-escuro.png` no `.env`.

---

## Prompt pronto para IA instalar tudo do zero

Quer deixar uma IA (Claude Code, Codex, Gemini CLI ou Antigravity) instalar o **Garage S3 + Garage Drive + Nginx + Cloudflare Tunnel** no seu servidor Linux automaticamente? Copie o prompt em [INSTALL_PROMPT.md](INSTALL_PROMPT.md) ou abaixo:

```markdown
Quero instalar do zero no meu servidor Ubuntu/Debian o **Garage S3** + o painel web **Garage Drive** (https://github.com/rogerin/garage-drive) para usar como meu Google Drive próprio.

### Parâmetros do meu ambiente (preencha antes de enviar)
- **Acesso ao servidor:** ssh usuario@SEU_IP (ou rodando localmente neste servidor)
- **Disco de dados do Garage:** /mnt/storage/garage/data (capacidade: ex. 500G)
- **Domínio da API S3:** s3.SEU-DOMINIO.com
- **Domínio do Drive Web:** drive.SEU-DOMINIO.com
- **Administrador do painel Web:** admin (gere uma senha forte, coloque em `DRIVE_ADMIN_PASS` e me entregue no final)
- **Publicação externa:** Cloudflare Tunnel (já autenticado em /etc/cloudflared) OU Nginx + Certbot HTTPS

### Passo a passo que você deve executar com segurança
1. **Pré-requisitos:** verifique/instale `curl`, `openssl`, `git`, `ffmpeg`, `nginx`, `apache2-utils` e `Node.js 22+`.
2. **Garage S3 (pule se já estiver instalado e ativo):**
   - Instale o binário oficial do Garage v2.x em `/usr/local/bin/garage`.
   - Crie o usuário de sistema `garage`, gere `/etc/garage/{rpc_secret,admin_token,metrics_token}` com `chmod 600`, crie `/etc/garage.toml` (base em `deploy/garage.toml.example`) com `api_bind_addr = "127.0.0.1:3900"` e `s3_region = "garage"`.
   - Configure e inicie `garage.service`, aplique o layout (`garage layout assign` + `apply`) e valide `sudo garage status`.
3. **Bucket e chave dedicada:**
   - Crie uma chave dedicada `garage-drive-key` (`--create-bucket`), crie pelo menos um bucket inicial (ou conceda `--read --write` em todos os buckets já existentes no Garage) e nunca versione as credenciais em nenhum repositório Git.
4. **Garage Drive:**
   - Clone `https://github.com/rogerin/garage-drive.git` em `/opt/garage-drive`.
   - Crie `/etc/garage-drive/garage-drive.env` (`chmod 600`, dono `garage:garage`) apontando `GARAGE_ENDPOINT=http://127.0.0.1:3900`, `GARAGE_PUBLIC_ENDPOINT=https://s3.SEU-DOMINIO.com`, `DRIVE_PORT=3912` e `DRIVE_THUMB_CACHE_DIR=/var/cache/garage-drive-thumbs`.
   - Instale e ative `/etc/systemd/system/garage-drive.service` e valide `http://127.0.0.1:3912/api/health`.
5. **Nginx + Autenticação + Domínio:**
   - Configure `/etc/nginx/sites-available/garage-drive` na porta `127.0.0.1:3913` **sem** `auth_basic` (o login é do próprio Garage Drive), com `client_max_body_size 0`, `proxy_request_buffering off` e `proxy_buffering off`, valide `nginx -t` e recarregue o Nginx.
   - Adicione `drive.SEU-DOMINIO.com -> http://127.0.0.1:3913` (e `s3.SEU-DOMINIO.com -> http://127.0.0.1:3900` se ainda não existir) no `/etc/cloudflared/config.yml`, registre o DNS com `cloudflared tunnel route dns` e reinicie o `cloudflared`.
6. **Validação ponta a ponta obrigatória:**
   - Teste `https://drive.SEU-DOMINIO.com` sem sessão (deve redirecionar para `/login`) e `GET /api/overview` sem sessão (deve retornar `401`).
   - Entre com o admin e teste: `GET /api/overview`, upload de teste, geração de link temporário 24h, e remova o arquivo de teste ao final.
   - Me entregue um resumo com URLs, status dos serviços e comandos de manutenção.
```

---

## Licença

MIT © 2026 [Rogério Alencar (@rogerin)](https://github.com/rogerin)
