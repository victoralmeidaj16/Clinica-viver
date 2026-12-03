import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { readSessionValue } from '@/server/auth';
import { readStudentSessionValue, STUDENT_SESSION_COOKIE } from '@/server/academic/studentSession';

// A sessão completa é validada no servidor em cada API. O proxy evita entregar
// páginas internas para visitantes sem cookie; a autorização por perfil
// continua no LayoutShell e, principalmente, nas APIs.
export function proxy(request: NextRequest) {
  const pathname = request.nextUrl.pathname;
  const persistentApi = [
    '/api/application/',
    '/api/auth/',
    '/api/infra/',
    '/api/pagamento/',
    '/api/agenda/',
    '/api/financeiro/',
    '/api/certificados/',
    '/api/public/certificados/',
    '/api/academico/',
    // A lista de convênios da vitrine lê o MySQL, e MySQL só existe na VPS.
    // Fora desta lista a rota executava na Vercel, onde `isMysqlConfigured()`
    // é falso: o formulário do paciente respondia 503 e caía no aviso "a lista
    // não carregou", com o banco cheio de convênios do outro lado.
    '/api/convenios/',
  ].some((prefix) => pathname.startsWith(prefix));

  if (process.env.VERCEL && persistentApi) {
    const backendOrigin =
      process.env.BACKEND_ORIGIN?.trim().replace(/\/$/, '') ||
      'https://app.clinicavivermais.cloud';
    const destination = new URL(`${pathname}${request.nextUrl.search}`, backendOrigin);
    return NextResponse.rewrite(destination);
  }

  const studentPage = pathname === '/aluno' || pathname.startsWith('/aluno/');
  if (studentPage) {
    if (pathname === '/aluno/login' || process.env.VERCEL) return NextResponse.next();
    const studentSession = readStudentSessionValue(request.cookies.get(STUDENT_SESSION_COOKIE)?.value);
    if (!studentSession) return NextResponse.redirect(new URL('/aluno/login', request.url));
    // A troca obrigatória de senha é decidida pelo banco (StudentShell + APIs).
    // O `mustChangePassword` do cookie é uma cópia do login e fica desatualizado
    // quando a gestão redefine a senha; usá-lo aqui criava um ciclo de redirects.
    return NextResponse.next();
  }

  // `/agendar/` é o link de marcação do psicólogo e `/pagar/sessao/` é a
  // cobrança de um agendamento específico: quem abre os dois é o paciente, que
  // não tem sessão na plataforma, e é esse o ponto. Sem estar aqui, a VPS
  // redireciona para o login quem abre o link — a Vercel não mostrava o
  // problema porque devolve `next()` antes desta checagem.
  const publicPage =
    pathname === '/' ||
    pathname === '/login' ||
    pathname === '/ativar-conta' ||
    pathname === '/redefinir-senha' ||
    pathname === '/vitrine' ||
    pathname.startsWith('/pagar/') ||
    pathname.startsWith('/agendar/') ||
    pathname.startsWith('/confirmar-contato/') ||
    pathname.startsWith('/encaminhar-contato/') ||
    // `/validar-certificado` é o endereço impresso no certificado: quem o abre
    // é quem recebeu o documento, sem conta na clínica. Mandá-lo ao login seria
    // transformar a conferência em obstáculo. (O `/validar` das declarações de
    // horas saiu junto com o código de conferência do relatório de estágio.)
    pathname === '/validarcertificados' ||
    pathname === '/validar-certificado' ||
    pathname.startsWith('/validar-certificado/') ||
    pathname === '/painel-certificados' ||
    pathname.startsWith('/painel-certificados/') ||
    pathname.startsWith('/previa-doc') ||
    pathname === '/relatorio-testes-plataforma.html' ||
    pathname.startsWith('/_next') ||
    // Arquivos de `public/` são servidos na raiz e caem neste matcher. Sem
    // esta linha, a VPS mandava a logo e as fotos da vitrine para o login: a
    // resposta ao `<img>` virava um 307, e a página pública abria com as
    // imagens quebradas. A lista é fechada, e não um `.qualquer-coisa`, para
    // que nenhuma rota da aplicação passe por engano — o que é sigiloso não
    // mora em `public/`, mas a trava aqui não depende disso.
    /\.(png|jpe?g|gif|svg|webp|avif|ico|woff2?|ttf|otf|txt|xml|webmanifest)$/i.test(pathname) ||
    pathname.startsWith('/api/auth');
  if (publicPage || pathname.startsWith('/api/')) return NextResponse.next();
  // Na Vercel o domínio público é apenas um proxy para a VPS. A sessão é
  // assinada e validada pelo backend da VPS; tentar validá-la novamente com
  // o segredo local do Vercel faria páginas internas redirecionarem ao login,
  // mesmo quando `/api/auth/me` já confirma a sessão na origem.
  if (process.env.VERCEL) return NextResponse.next();
  const session = readSessionValue(request.cookies.get('viver_mais_session')?.value);
  if (!session) {
    const login = new URL('/login', request.url);
    login.searchParams.set('next', pathname);
    return NextResponse.redirect(login);
  }
  const adminPage = ['/gestao', '/relatorios', '/convenios', '/configuracoes', '/linha-do-tempo', '/ajuda'].some((prefix) => pathname.startsWith(prefix));
  const financeiroPage = ['/gestao/financeiro', '/convenios', '/ajuda'].some((prefix) => pathname.startsWith(prefix));
  // `/meu-cadastro` é o destino do fluxo de ativação de conta e precisa ficar
  // acessível ao psicólogo logo após a definição da senha.
  const professionalPage = ['/pacientes', '/meu-financeiro', '/agenda', '/sessao', '/meu-cadastro', '/linha-do-tempo', '/relatorios', '/ajuda'].some((prefix) => pathname.startsWith(prefix));
  const allowed = session.role === 'admin'
    ? adminPage
    : session.role === 'financeiro'
      ? financeiroPage
      : professionalPage;
  if (!allowed) {
    const destino = session.role === 'admin'
      ? '/gestao/cockpit'
      : session.role === 'financeiro'
        ? '/gestao/financeiro'
        : '/pacientes';
    return NextResponse.redirect(new URL(destino, request.url));
  }
  return NextResponse.next();
}

export const config = { matcher: ['/((?!favicon.ico).*)'] };
