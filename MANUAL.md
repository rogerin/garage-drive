# Manual de Uso — Garage Drive (v2.4)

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
