# Prompt Pronto — Instalação Completa do Garage S3 + Garage Drive

Copie e cole o prompt abaixo na sua IA (Claude Code, Codex, Gemini CLI, Antigravity ou Cursor) substituindo apenas os 5 campos em **Parâmetros do meu ambiente**.

```markdown
Quero instalar do zero no meu servidor Ubuntu/Debian o **Garage S3** + o painel web **Garage Drive** (https://github.com/rogerin/garage-drive) para usar como meu Google Drive próprio, com preview de vídeos (miniaturas automáticas via FFmpeg), upload de arquivos grandes (multipart 20 MB) e autenticação segura.

### Parâmetros do meu ambiente
- **Servidor:** ssh usuario@SEU_IP (ou rodando direto nesta máquina)
- **Pasta de dados do Garage (disco/HD):** /mnt/storage/garage/data (capacidade: 500G)
- **Domínio da API S3:** s3.SEU-DOMINIO.com
- **Domínio do Drive Web:** drive.SEU-DOMINIO.com
- **Publicação externa:** Cloudflare Tunnel (/etc/cloudflared/config.yml) OU Nginx + Certbot HTTPS

### Regras de segurança obrigatórias
- Nunca salvar chaves S3 ou senhas em repositórios Git nem no frontend HTML/JS.
- Todos os arquivos `.env` e segredos devem ficar fora do código (`/etc/garage/` e `/etc/garage-drive/`) com permissão `chmod 600`.
- O painel web usa o login próprio do Garage Drive (tela `/login`): defina `DRIVE_ADMIN_USER`/`DRIVE_ADMIN_PASS` antes do 1º start e remova `DRIVE_ADMIN_PASS` do `.env` depois que o admin for criado. Não use `auth_basic` no Nginx.

### Execução passo a passo
1. **Dependências:** verifique/instale `curl`, `openssl`, `git`, `ffmpeg`, `nginx`, `apache2-utils` e `Node.js 22+`.
2. **Garage S3 (se ainda não estiver rodando):**
   - Instale o Garage v2.3.0+ em `/usr/local/bin/garage`.
   - Crie o usuário de sistema `garage`, gere `/etc/garage/{rpc_secret,admin_token,metrics_token}` (`chmod 600`), crie `/etc/garage.toml` (base em `deploy/garage.toml.example`) escutando em `127.0.0.1:3900` com `s3_region = "garage"`.
   - Crie e ative `/etc/systemd/system/garage.service`, aplique o layout (`garage layout assign` + `garage layout apply --version 1`) e confirme `sudo garage status`.
3. **Buckets e chave dedicada:**
   - Crie a chave `garage-drive-key` (`sudo garage key create garage-drive-key` e `sudo garage key allow --create-bucket garage-drive-key`).
   - Conceda `--read --write` à `garage-drive-key` em todos os buckets existentes (ou crie um bucket inicial `meus-arquivos`).
4. **Instalação do Garage Drive:**
   - Clone `https://github.com/rogerin/garage-drive.git` em `/opt/garage-drive`.
   - Crie `/etc/garage-drive/garage-drive.env` (`chmod 600`, dono `garage:garage`) com:
     - `GARAGE_ENDPOINT=http://127.0.0.1:3900`
     - `GARAGE_PUBLIC_ENDPOINT=https://s3.SEU-DOMINIO.com`
     - `GARAGE_REGION=garage`
     - `GARAGE_ACCESS_KEY_ID` e `GARAGE_SECRET_ACCESS_KEY` da chave criada
     - `DRIVE_HOST=127.0.0.1`, `DRIVE_PORT=3912`
     - `DRIVE_THUMB_CACHE_DIR=/var/cache/garage-drive-thumbs`
   - Crie `/var/cache/garage-drive-thumbs` (dono `garage:garage`), instale `/opt/garage-drive/deploy/garage-drive.service` em `/etc/systemd/system/`, ative com `systemctl enable --now garage-drive` e valide `curl -fsS http://127.0.0.1:3912/api/health`.
5. **Nginx + Cloudflare Tunnel:**
   - Gere uma senha forte para o admin, grave em `DRIVE_ADMIN_PASS` e confirme no log do serviço que o administrador foi criado.
   - (Opcional) Se eu fornecer um cliente OAuth do Google do tipo *Aplicativo da Web*, grave `GOOGLE_CLIENT_ID` e `GOOGLE_CLIENT_SECRET` no `.env` e confirme que o URI `https://drive.SEU-DOMINIO.com/api/auth/google/callback` está autorizado no cliente.
   - Instale `/opt/garage-drive/deploy/nginx-drive.conf` em `/etc/nginx/sites-available/garage-drive` apontando para `127.0.0.1:3912`, com `server_name drive.SEU-DOMINIO.com`, `client_max_body_size 0`, `proxy_request_buffering off` e `proxy_buffering off`, ative o symlink e valide `sudo nginx -t && sudo systemctl reload nginx`.
   - Adicione a rota `drive.SEU-DOMINIO.com -> http://127.0.0.1:3913` (e `s3.SEU-DOMINIO.com -> http://127.0.0.1:3900` se necessário) no `/etc/cloudflared/config.yml`, crie o DNS com `sudo cloudflared tunnel route dns <TUNNEL_ID> drive.SEU-DOMINIO.com` e reinicie `cloudflared`.
6. **Validação final obrigatória:**
   - Confirme `https://drive.SEU-DOMINIO.com` sem credenciais retorna `401`.
   - Confirme com credenciais que `/api/overview` lista os buckets, faça upload de um arquivo de teste, valide o download por link pré-assinado 24h e remova o arquivo de teste.
   - Me entregue o resumo com URL, usuário/senha do administrador (ou onde está salvo) e status de `garage`, `garage-drive`, `nginx` e `cloudflared`.
```
