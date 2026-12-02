# Mapa de páginas da Clínica Viver Mais

Levantamento de 24/11/2026 sobre o código do repositório. As tabelas descrevem o que aparece em cada página e como chegar a ela. Os trechos entre colchetes representam o identificador ou token incluído no link. Para consultar as regras de cada fluxo, veja o [catálogo de funcionalidades](FUNCIONALIDADES.md).

## Por onde entrar

O login profissional encaminha o psicólogo para **Meus Pacientes**, a gestão para o **Painel da clínica** e o financeiro para **Financeiro & Repasses**. O aluno entra pelo portal acadêmico. No ambiente profissional, o sino no cabeçalho abre notificações com atalhos para os itens correspondentes. [Login](../../apps/web/src/app/login/page.tsx) · [Menu por perfil](../../apps/web/src/components/layout/Sidebar.tsx) · [Sino de notificações](../../apps/web/src/components/layout/NotificationsBell.tsx)

## Site, triagem e links individuais

| Página | O que a pessoa encontra ou faz |
| --- | --- |
| `/` | Página inicial de apresentação da Viver Mais. |
| `/vitrine` | Consulta profissionais e serviços, escolhe modalidade, público e turnos, preenche a triagem e recebe o protocolo. O credenciamento de psicólogos também começa aqui. |
| `/agendar/[token]` | Pelo link de agenda do psicólogo, o paciente consulta datas e horários disponíveis, informa seus dados e confirma a marcação. A tela apresenta o pagamento quando aplicável. |
| `/pagar/sessao/[token]` | Checkout da sessão. Mostra a situação da cobrança e as opções disponíveis, como QR Code Pix, copia e cola ou cartão. |
| `/confirmar-contato/[id]` | O profissional responde à oferta de atendimento. A tela muda conforme a etapa, do aceite à confirmação de que chamou o paciente. |
| `/encaminhar-contato/[id]` | Permite ao profissional confirmar o encaminhamento para outro colega e consultar o resultado. |
| `/login` | Acesso profissional por e-mail e senha. |
| `/ativar-conta` | Definição da senha no primeiro acesso pelo link de ativação. |
| `/redefinir-senha` | Solicitação de recuperação e definição de nova senha pelo link recebido. |

Fontes para os fluxos públicos. [Vitrine](../../apps/web/src/app/vitrine/page.tsx) · [Agendamento por link](../../apps/web/src/app/agendar) · [Checkout](../../apps/web/src/app/pagar/sessao)

## Área do psicólogo

| Página | O que aparece e onde agir |
| --- | --- |
| `/pacientes` | Carteira de pacientes, cadastro manual e acesso ao prontuário do paciente selecionado. |
| `/linha-do-tempo` | Dados do paciente, próxima sessão, abas de prontuários e sessões, rascunhos e formulário de registro clínico. |
| `/pacientes/[id]/documentos` | Área de documentos psicológicos do paciente selecionado. |
| `/meu-cadastro` | Dados profissionais, situação do cadastro, condições de atendimento, vínculos acadêmicos e termo de adesão. |
| `/agenda` | **Sessões e confirmações** reúne os atendimentos. **Agenda e disponibilidade** reúne a grade publicada, os horários, as durações por período e os bloqueios. A página também oferece cadastro de atendimento e link para o paciente agendar. |
| `/meu-financeiro` | Extrato por mês com paciente, origem, valor recebido, forma de pagamento e crédito do profissional. Também reúne os recebíveis. |
| `/ajuda` | Guia de uso com índice, orientação por tarefa e manual para download. Também está no menu da gestão e do financeiro. |

Fontes da área profissional. [Carteira](../../apps/web/src/app/pacientes/page.tsx) · [Prontuário e sessões](../../apps/web/src/components/timeline/ClinicalTimelineWorkspace.tsx) · [Agenda](../../apps/web/src/app/agenda/page.tsx)

## Gestão da clínica e financeiro

O menu do perfil financeiro reúne **Financeiro & Repasses**, **Convênios PJ** e **Ajuda**. A gestão também acessa as páginas administrativas abaixo. As ações dentro de cada tela dependem das permissões da sessão. [Menu lateral](../../apps/web/src/components/layout/Sidebar.tsx) · [Controle de navegação](../../apps/web/src/components/layout/LayoutShell.tsx)

| Página | O que aparece e onde agir |
| --- | --- |
| `/gestao/cockpit` | Painel da clínica com fila de triagem, prazos das ofertas, espera, credenciamentos e ocorrências. Permite abrir um cadastro e devolver um encaminhamento ao rodízio. |
| `/gestao/agenda` | Agenda dos profissionais. Permite buscar por paciente ou psicólogo, filtrar sessões abertas, realizadas ou canceladas, cadastrar atendimento e editar horário, situação ou vencimento. |
| `/gestao/psicologos` | Busca e filtros de profissionais. Os cartões mostram situação, capacidade e posição no rodízio quando disponível. Há ações de cadastro, edição e ajuste de limite de pacientes. |
| `/gestao/pacientes` | Diretório da clínica com busca, filtros e ordenação. A ficha lateral reúne os dados de gestão do paciente. |
| `/gestao/cursos` | Catálogo de cursos, turmas e demandas de atendimento da clínica-escola. |
| `/gestao/financeiro` | Panorama financeiro, recebíveis, repasses, pacotes de pacientes, créditos educacionais e prévia de NFS-e. |
| `/convenios` | Lista de convênios PJ, cadastro e detalhes de cada convênio. No faturamento, seleciona-se o período para revisar os atendimentos e a fatura. |
| `/relatorios` | Indicadores mensais de fila, prazo de contato, perfil e origem dos pacientes em triagem, modalidades, atendimentos e eventos de auditoria. |
| `/gestao/relatorios` | Seleção de área e filtros, tabela de resultados e exportação em Excel ou PDF. |
| `/relatorios/declaracao` | Seleção do profissional e do período, prévia editável, emissão e impressão da declaração de horas. |
| `/gestao/avisos` | Modelos de mensagens e painel de envios de avisos. |
| `/configuracoes/integracoes` | Painéis de integração da clínica com Asaas, WhatsApp e NFS-e. |
| `/gestao/redefinir-senha` | Geração de link individual de uso único para redefinir a senha de um psicólogo. |

Fontes das telas de gestão. [Painel da clínica](../../apps/web/src/app/gestao/cockpit/page.tsx) · [Financeiro & Repasses](../../apps/web/src/app/gestao/financeiro/page.tsx) · [Relatórios por área](../../apps/web/src/app/gestao/relatorios/page.tsx)

## Portal do aluno e gestão acadêmica

O portal usa sessão própria de aluno. A gestão de matrículas e aulas fica em uma página distinta da gestão das turmas e demandas clínicas. [Páginas do aluno](../../apps/web/src/app/aluno) · [Gestão acadêmica](../../apps/web/src/components/academic/management/AcademicManagement.tsx)

| Página | O que aparece e onde agir |
| --- | --- |
| `/aluno/login` | Formulário de entrada do aluno. |
| `/aluno/trocar-senha` | Troca obrigatória de senha quando exigida pela conta. |
| `/aluno` | Painel inicial do aluno com acesso aos estudos. |
| `/aluno/cursos` | Lista dos cursos do aluno. |
| `/aluno/cursos/[cursoId]` | Detalhes do curso e acesso às suas aulas. |
| `/aluno/aulas/[aulaId]` | Conteúdo da aula e acompanhamento da conclusão. |
| `/aluno/certificados` | Certificados disponíveis para o aluno. |
| `/aluno/minha-conta` | Dados da conta do aluno. |
| `/gestao/academico` | Abas **Alunos**, **Cursos e aulas** e **Matrículas** para administrar o portal. |

## Certificados e páginas auxiliares

| Página | Conteúdo e condição de acesso |
| --- | --- |
| `/painel-certificados` | Painel com controle de acesso próprio, pesquisa dos registros e acesso à emissão. |
| `/painel-certificados/novo` | Editor com envio da arte, posicionamento do QR Code e do carimbo, prévia e salvamento. |
| `/validar-certificado` | Consulta pública por código. |
| `/validar-certificado/[codigo]` | Resultado da consulta ao abrir o link do certificado. |
| `/validarcertificados` | Endereço alternativo que reutiliza a consulta por código. O proxy o classifica como público, mas a lista pública do layout omite esse endereço. Prefira o endereço principal para consulta sem sessão. |
| `/previa-doc` | Prévia técnica da declaração de horas, preenchida com dados de exemplo para conferir o layout. |
| `/financeiro` | Página que renderiza um painel financeiro, fora dos menus e das listas de rotas internas permitidas. A entrada operacional é **Financeiro & Repasses**. |

Fontes das rotas auxiliares. [Painel de certificados](../../apps/web/src/app/painel-certificados) · [Regras do proxy](../../apps/web/src/proxy.ts) · [Regras do layout](../../apps/web/src/components/layout/LayoutShell.tsx)
