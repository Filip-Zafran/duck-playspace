(() => {
  const normalizePath = path => path.replace(/\/+$/, '') || '/';
  const pathAliases = {
    '/quiz-editor': '/communication'
  };
  const currentPath = pathAliases[normalizePath(window.location.pathname)] || normalizePath(window.location.pathname);

  const dataPaths = new Set(['/upload-data', '/upload-results', '/groups', '/events', '/data-filters']);
  const communicationPaths = new Set(['/poll', '/feedback', '/communication', '/quiz', '/quiz-public']);
  const isQuizEditor = currentPath.startsWith('/quiz-editor');
  const section = dataPaths.has(currentPath) ? 'data'
    : (communicationPaths.has(currentPath) || isQuizEditor) ? 'communication'
      : null;

  document.querySelectorAll('.navbar .nav-link').forEach(link => {
    const linkPath = normalizePath(new URL(link.href, window.location.origin).pathname);
    const isDataLink = dataPaths.has(linkPath);
    const isCommunicationLink = communicationPaths.has(linkPath) || linkPath.startsWith('/quiz-editor');
    const belongsToCurrentSection = section === 'data' ? isDataLink
      : section === 'communication' ? isCommunicationLink
        : false;
    link.hidden = !belongsToCurrentSection;
  });

  const subnav = document.querySelector('.navbar');
  if (subnav) subnav.classList.toggle('nav-section-hidden', section === null);

  document.querySelectorAll('.navbar .nav-link').forEach(link => {
    const linkPath = normalizePath(new URL(link.href, window.location.origin).pathname);
    const isCurrentPage = linkPath === currentPath;
    link.classList.toggle('active', isCurrentPage);
    if (isCurrentPage) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  });
})();
