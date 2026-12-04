# Manual de Uso — Garage Drive (v2.5)

Guia prático completo para aproveitar todos os recursos de produtividade do **Garage Drive**.

---

## 1. Visão Geral da Interface

1. **Barra Lateral Esquerda:**
   - **Meu Drive:** painel geral com espaço ocupado, projetos agrupados, todos os buckets e envios recentes.
   - **Recentes:** últimos 120 arquivos publicados em qualquer bucket.
   - **Favoritos:** itens marcados com estrela (`★`) neste navegador.
   - **Links Compartilhados:** painel central de todos os links curtos `/s/:code` criados, com contagem de acessos e revogação em 1 clique.
   - **Projetos Agrupados (Tree View):** reúne arquivos por projeto (regras em `projects.json` + detecção automática) em uma **árvore expansível de pastas e subpastas** (`▸` / `▾`) tanto na barra lateral quanto na área central (com opção de alternar entre *Pastas & Subpastas* e *Todos os arquivos*).
   - **Buckets S3:** navegação completa por pastas virtuais e criação de novos buckets (`+ Novo`).
2. **Barra Superior:**
   - Busca instantânea por nome, caminho, bucket ou projeto;
   - Botão **`Ir para… ⌘K`** (Command Palette estilo Spotlight);
   - Botão **`Receber Arquivos`** para criar links públicos de upload (Drop Request).
3. **Gaveta Lateral Direita (Preview & Inspetor):**
   - Exibe player de vídeo/áudio, imagem, PDF, prévia de código/texto, metadados S3, navegação rápida (`‹` / `›`) e o **Inspetor de Backups** para arquivos `.zip` e `.tar*`.

---

## 2. Atalhos de Teclado

| Atalho | Ação |
|---|---|
| **`⌘K` / `Ctrl+K`** | Abre a **Command Palette** para saltar para pastas, projetos, arquivos ou ações |
| **`⌘V` / `Ctrl+V`** | **Cola um print ou arquivo copiado**, envia em 2º plano e já copia o link curto `/s/` (7 dias) |
| **`⌘A` / `Ctrl+A`** | Seleciona ou desmarca todos os arquivos visíveis na tela |
| **`Shift + Clique`** | Seleciona um intervalo contínuo de arquivos |
| **`⌘/Ctrl + Clique`** | Alterna a seleção de um card/linha sem abrir o preview |
| **`←` / `→`** (ou `↑` / `↓`) | Com o preview aberto, avança ou volta entre os arquivos da lista atual |
| **`Esc`** | Fecha modais → limpa seleção múltipla → fecha a gaveta de preview |

---

## 3. Uploads em 2º Plano, Pastas Recursivas e `⌘V`

- **Arrastar e Soltar na Tela:** arraste arquivos ou **pastas inteiras** do computador para qualquer área do Drive. Toda a hierarquia de subpastas é mantida automaticamente.
- **Bandeja Flutuante (Canto Inferior Direito):** os uploads rodam em paralelo em segundo plano — você pode minimizar a bandeja (`—`) e continuar navegando ou assistindo vídeos enquanto sobe vários GB.
- **Arquivos Grandes (`> 20 MB`):** usam automaticamente **S3 Multipart Upload em blocos de 20 MB**, funcionando sem erro `413` mesmo atrás do plano gratuito da Cloudflare (limite de 100 MB por requisição).
- **Colar Print ou Arquivo (`⌘V`):** copie uma captura de tela ou arquivo e pressione `⌘V` no Drive. O arquivo sobe imediatamente e o link curto `/s/` já vai direto para a sua área de transferência.

---

## 4. Seleção em Lote e Download `.zip` via Streaming

- **Ações em Massa:** marque múltiplos arquivos (checkbox, `Shift+Clique` ou `⌘A`) para abrir a barra flutuante inferior com:
  - **Baixar `.zip`** (streaming direto no servidor, sem usar espaço temporário em disco);
  - **Compartilhar (`/s/`)** (cria uma única página pública com a coleção selecionada);
  - **Copiar Links** (gera todas as URLs S3 pré-assinadas de 24h de uma vez);
  - **Mover** (transfere todos os selecionados para outro bucket/pasta);
  - **Excluir** (remoção em lote com confirmação).
- **Download `.zip` de Pastas e Projetos:** clique em **`Baixar .zip`** no topo de qualquer pasta/projeto ou no ícone de download que aparece ao passar o mouse sobre qualquer pasta.

---

## 5. Links Curtos de Entrega (`/s/:code`) e Drop Requests

- **Página Pública de Entrega:** clique em **`Compartilhar (/s/)`** em um arquivo, pasta, projeto ou seleção em lote. Escolha título, mensagem opcional e validade (`1h`, `24h`, `7d`, `30d` ou `Sem expirar`). Quem receber o link assiste aos vídeos e baixa os arquivos (individuais ou tudo em `.zip`) sem precisar de login no seu Drive.
- **Receber Arquivos de Terceiros (Drop Request):** clique em **`Receber Arquivos`** no topo da tela, escolha o bucket e a pasta de destino e envie o link gerado. Terceiros conseguem enviar arquivos pesados (com multipart de 20 MB) direto para aquela pasta, sem ver nenhum outro arquivo seu.
- **Controle Total:** em **Links Compartilhados** na barra lateral, acompanhe o número de visualizações e clique em **Revogar** para desativar qualquer link instantaneamente.

---

## 6. Inspetor de Backups (`.zip`, `.tar.zst`, `.tar.gz`, `.tar`)

Ao clicar em um arquivo compactado suportado:
1. O servidor lê apenas o diretório central via `HTTP Range` (para `.zip`) ou percorre o stream local (para `.tar.zst` / `.tar.gz` / `.tar`), exibindo todos os arquivos internos e o tamanho descompactado.
2. Use o campo de busca **"Filtrar arquivo dentro do backup…"** para localizar qualquer item.
3. Clique em **`Extrair`** ao lado do item desejado para baixar **apenas aquele arquivo** em segundos, sem precisar transferir o backup completo.


---

## 7. Modo Review & Aprovação estilo *Frame.io* (v2.1)

Transforme cada link `/s/:code` e a gaveta lateral do Drive em uma sala completa de revisão de vídeos e criativos:

1. **Comentários presos no segundo exato (`00:14`):**
   - Ao clicar no campo de comentário durante a reprodução de um vídeo ou áudio, o player pausa sozinho e captura o segundo atual (`⏱ 00:14`).
   - Marcadores visuais aparecem na trilha logo abaixo do vídeo; clicar no marcador ou no botão `▶ 00:14` salta o player diretamente para aquele instante.
   - Marque comentários concluídos com **`✓ Resolver`**.
2. **Selo de decisão em 1 clique (`⏳ Em Revisão` • `🛠️ Pedir Ajuste` • `✓ Aprovar`):**
   - As aprovações feitas por clientes/parceiros na página pública `/s/:code` aparecem instantaneamente nos cards e listas do painel principal, com filtro dedicado na barra de ferramentas (**Revisão: Aprovados / Pedir Ajuste / Com comentários**).
3. **Exportação de Briefing / Prompt para IA ou Editor:**
   - Clique em **`Briefing IA`** no topo de uma pasta/projeto, na barra de seleção em lote ou no topo de um link `/s/:code` para copiar um resumo em Markdown com todos os caminhos `s3://...` e ajustes ordenados por timestamp (`[MM:SS]`), pronto para colar em agentes de IA ou enviar para edição.


---

## 8. Tour Guiado de 1º Acesso & Ajuda In-App (v2.2)

- **Onboarding automático:** no primeiro acesso ao painel, o **Tour Guiado com Spotlight** abre automaticamente apresentando o propósito da plataforma e iluminando cada recurso passo a passo (navegação por setas `←`/`→` ou `Esc` para pular).
- **Botão `? Como usar`:** sempre visível no topo direito do painel (e também nas páginas públicas `/s/:code`) para refazer o tour guiado ou abrir o **Guia Rápido & Atalhos** sem sair da tela.

---

## 9. Login, Meu Espaço e Compartilhamento com Pessoas (v2.4)

1. **Entrar e criar conta:** acesse o endereço do Drive e use a tela de login. Quem ainda não tem acesso clica em **Criar conta**; a conta fica *aguardando aprovação* até o administrador liberar (ou entra direto, se o cadastro estiver aberto).
2. **Minhas Pastas:** cada pessoa tem um espaço só dela. Só você vê o que está ali, a não ser que compartilhe uma pasta. Uploads, novas pastas e o `⌘V` vão para o seu espaço por padrão.
3. **Compartilhar com pessoas:** abra uma pasta do seu espaço e clique em **Compartilhar com pessoas** (ou no ícone de pessoa no cartão da pasta). Escolha quem e a permissão:
   - **Pode ver e baixar:** a pessoa abre, baixa e comenta;
   - **Pode editar e enviar:** a pessoa também sobe, move e exclui arquivos dentro da pasta.
4. **Compartilhados comigo:** as pastas que outras pessoas abriram para você aparecem na barra lateral, cada uma com o nome de quem compartilhou. Você continua no seu ambiente: favoritos e pastas abertas são só seus.
5. **Menu do avatar (canto inferior esquerdo):** *Pastas que compartilhei* (remover acessos ou sair de uma pasta recebida), *Trocar senha* e *Sair*.
6. **Administrador:** vê todos os buckets e projetos e usa *Gerenciar usuários* para aprovar cadastros, adicionar pessoas (a senha inicial é copiada para enviar), desativar, tornar admin, redefinir senha ou excluir o acesso. Excluir um usuário não apaga os arquivos do espaço dele.

## 10. Entrar com Google e Sincronizar com o Google Drive (v2.5)

> As seções 11 a 13 também são da v2.5.

1. **Entrar com Google:** na tela de login, clique em **Entrar com Google** e escolha sua conta do Gmail.
   - Se o administrador já tinha cadastrado você com esse e-mail, você cai direto no seu espaço.
   - Se é a primeira vez, a conta é criada e segue a regra de cadastro do servidor (aguardar aprovação ou entrar direto).
   - Quem se cadastrou digitando o e-mail entra primeiro com a senha e conecta o Google no menu da conta. Depois disso, o botão do Google também passa a funcionar.
2. **Senha:** contas criadas pelo Google começam sem senha. Para entrar também com usuário e senha, use **Criar senha** no menu do avatar.
3. **Conectar o Google Drive:** abra o menu do avatar → **Google Drive** → **Conectar Google Drive** e autorize o acesso. A permissão é só de leitura: nada é alterado no seu Google Drive.
4. **Nova sincronização:**
   - Navegue por *Meu Drive*, *Compartilhados comigo* ou *Drives compartilhados*, entre na pasta desejada e confira o destino. O padrão é `Minhas Pastas/Google Drive/<pasta>`.
   - Clique em **Sincronizar esta pasta**.
   - A primeira cópia começa na hora, e o progresso aparece na própria janela.
5. **Como a sincronização funciona:**
   - Arquivos novos ou alterados no Google Drive são copiados para cá. O que não mudou é pulado.
   - Nada é apagado de nenhum dos lados.
   - Documentos, Planilhas e Apresentações do Google viram `.docx`, `.xlsx` e `.pptx`. Formulários e atalhos são ignorados.
   - Com **Automática** marcada, a pasta sincroniza sozinha no intervalo definido pelo servidor (padrão: a cada 1 hora).
   - *Sincronizar agora* força uma rodada.
   - *Remover* apaga só a regra: os arquivos já copiados continuam aqui.
6. **Desconectar:** no mesmo painel, **Desconectar** revoga o acesso no Google e pausa as sincronizações. Se o acesso expirar, aparece o aviso **Reconectar**.

## 11. Painel do Time, E-mail e Avisos Diretos (admin, v2.5)

1. **Painel do time** (menu do avatar → *Painel do time*): mostra, para cada pessoa, o espaço ocupado, a quantidade de arquivos, os status de revisão (em revisão, ajustes, aprovados), as pastas compartilhadas e recebidas, o último acesso e os últimos arquivos (clique para abrir). *Ver arquivos* abre o espaço da pessoa.
2. **Cadastrar pessoa:** *+ Cadastrar pessoa* → preencha nome, usuário, e-mail e senha. Com *Enviar convite por e-mail* marcado, a pessoa recebe o acesso no e-mail. Sem e-mail, os dados de acesso são copiados para você enviar.
3. **Notificar:** no painel do time (uma pessoa ou *Notificar o time*) ou no painel de um arquivo (*Notificar time*). Escreva assunto e mensagem e escolha e-mail e/ou notificação no navegador. Com arquivo, o e-mail leva a prévia (imagem, capa do vídeo ou trecho do texto) e um botão que abre o arquivo direto no Drive.
4. **Configurar e-mail (SMTP):** servidor, porta (465 com TLS ou 587 com STARTTLS), usuário, senha e remetente. Use *Enviar teste* antes de salvar. A senha nunca volta para a tela.
5. **Avisos automáticos por e-mail:** pasta compartilhada com você, cadastro aguardando aprovação (para os admins), acesso aprovado, aprovação, ajuste ou comentário de cliente em link `/s/`, sincronização com falha e vídeo publicado no YouTube. Cada pessoa pode desligar em *Notificações por e-mail* no menu do avatar.

## 12. Prévias e Edição de Documentos (v2.5)

1. **Prévias no painel lateral:**
   - Markdown aparece formatado.
   - Word (`.docx`) aparece como documento.
   - Planilhas (`.xlsx`, `.xls`, `.ods`, `.csv`) aparecem como tabela, com abas e as primeiras 500 linhas.
2. **Editar:** em `.md`, `.txt`, `.csv`, `.json`, `.yml`, `.html` e arquivos de código de até 5 MB, clique em **✎ Editar** (só aparece onde você pode gravar).
   - O Markdown mostra a prévia ao vivo ao lado.
   - `⌘S` / `Ctrl+S` salva.
   - Se outra pessoa salvou o arquivo depois que você abriu, o Drive avisa em vez de sobrescrever.
3. Word e planilhas são só para leitura no navegador: para editar, baixe o arquivo ou use o Google Drive.

## 13. YouTube, Resumo com IA e Notificações no Navegador (v2.5)

1. **YouTube:** no painel *Google Drive e YouTube*, conecte o canal.
   - Abra um vídeo, clique em **Publicar no YouTube**, defina título, descrição e visibilidade (*Sugerir com IA* preenche para você) e publique.
   - O progresso aparece no mesmo painel.
2. **Resumo com IA:** no painel de um arquivo, **✦ Resumo com IA** gera resumo, etiquetas e um nome de arquivo sugerido (clique para copiar). O resumo fica guardado até o arquivo mudar.
3. **Google Picker:** em *Nova sincronização*, **Escolher com o Google Picker** abre o seletor do Google. Uma pasta vira sincronização; arquivos soltos viram importação única.
4. **Notificações no navegador:** menu do avatar → **Ativar notificações** e permita no navegador. Você recebe um aviso de teste na hora.

## 14. Prompt para IA: envio organizado e backup (v2.5)

1. No menu do avatar (ou em *Minhas Pastas*), clique em **✦ Prompt para IA**, dê um nome para a chave (ex.: "Claude no MacBook") e clique em **Gerar chave e prompt**.
2. Copie o prompt (ou baixe o `.md`) e cole no Claude Code, Codex ou outro agente com terminal.
   - O agente cria uma skill com o nome do seu drive (ex.: `garage-drive`) e guarda a chave fora da skill.
   - Depois faz um envio de teste em `_teste-ia/`.
3. A partir daí, peça coisas como:
   - "manda esses arquivos para o projeto X";
   - "faz backup desta pasta".
   O agente organiza em `Projetos/<projeto>/<AAAA-MM>/<tipo>/`, `Entregas/` ou `Backups/<origem>/<AAAA>/` e confere o envio.
4. **Segurança:** a chave só lista, envia, cria pastas e baixa dentro da sua pasta. Ela não apaga, não move e não compartilha nada. Em *Suas chaves* você vê o último uso e revoga uma chave na hora.

## 15. Compartilhar arquivo, pasta ou bucket com pessoas (v2.5)

- **Arquivo:** no painel do arquivo, use **Compartilhar com pessoa**. A pessoa vê só aquele arquivo em *Compartilhados comigo*: clique e ele abre com a prévia.
- **Pasta:** use **Compartilhar com pessoas** na pasta ou no cartão dela. A pessoa recebe a pasta com as subpastas.
- **Bucket inteiro** (só admin): abra o bucket na raiz e use **Compartilhar bucket**.
- Em todos os casos você escolhe *pode ver e baixar* ou *pode editar e enviar*, e a pessoa recebe aviso por e-mail (com prévia, no caso de arquivo) e push.

