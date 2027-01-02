(() => {
  const normalizePath = path => path.replace(/\/+$/, '') || '/';
  const pathAliases = {
    '/quiz-editor': '/communication'
  };
  const currentPath = pathAliases[normalizePath(window.location.pathname)] || normalizePath(window.location.pathname);

  const dataPaths = new Set(['/upload-data', '/upload-results', '/groups', '/events', '/data-filters', '/meetup-runs']);
  const communicationPaths = new Set(['/poll', '/feedback', '/communication', '/quiz', '/quiz-public', '/are-you-free']);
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
  if (subnav) {
    subnav.classList.toggle('nav-section-hidden', section === null);
    if (!subnav.querySelector('a[href="/meetup-runs"]')) {
      const meetupRunsLink = document.createElement('a');
      meetupRunsLink.href = '/meetup-runs';
      meetupRunsLink.className = 'nav-link';
      meetupRunsLink.textContent = 'Auto-Event Creator';
      subnav.appendChild(meetupRunsLink);
    }
  }

  document.querySelectorAll('.navbar .nav-link').forEach(link => {
    const linkPath = normalizePath(new URL(link.href, window.location.origin).pathname);
    const isCurrentPage = linkPath === currentPath;
    link.classList.toggle('active', isCurrentPage);
    if (isCurrentPage) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  });

  if (subnav) {
    let orderPin = document.querySelector('.events-order-pin');
    if (!orderPin) {
      orderPin = document.createElement('aside');
      orderPin.className = 'events-order-pin order-explainer';
      orderPin.setAttribute('aria-labelledby', 'eventsOrderTitle');
      orderPin.innerHTML = `
        <h2 id="eventsOrderTitle">The Order</h2>
        <p><strong>The Order</strong> is one shared, fairness-based queue across all events. Each event’s matching rules—group type, relationship style, age compatibility, and gender composition where applicable—filter this same queue. Ineligible people are skipped without changing position.</p>
        <ol>
          <li>Invite the highest-ranked people who fit the event, scanning The Order from the top.</li>
          <li>After declining: 14-day block from the decline, then move to the bottom.</li>
          <li>After no response: send the reminder, then a 14-day block from the deadline and move to the bottom.</li>
          <li>After attending: 30-day block from the event date, then move to the bottom.</li>
        </ol>
        <p class="order-explainer-note"><strong>Status:</strong> intended policy; the current matcher still uses participant record order.</p>`;
      subnav.insertAdjacentElement('afterend', orderPin);
    }
    orderPin.hidden = section !== 'data';

    let workflowPin = document.querySelector('.events-workflow-pin');
    if (!workflowPin) {
      workflowPin = document.createElement('aside');
      workflowPin.className = 'events-workflow-pin';
      workflowPin.setAttribute('aria-labelledby', 'eventsWorkflowTitle');
      workflowPin.innerHTML = `
        <h2 id="eventsWorkflowTitle">🚀 A simple workflow</h2>
        <ol>
          <li>Upload or update participant records in <a href="/upload-data">Events → Upload Data</a>.</li>
          <li>Review the groups, then plan the event in <a href="/events">Events → Event Planner</a>.</li>
          <li>Create a standard scheduling poll in <a href="/poll">Comms → Polls</a>, or build the editable date/time email in <a href="/are-you-free">Comms → E-mails → Are you Free</a>. Each invitee’s link tracks their answer by email.</li>
          <li>After the event, record each person as Yes or No in <a href="/upload-results">Events → Upload results</a>.</li>
          <li>Use <a href="/dashboard">Users Dashboard</a> for event records, participation, and separate date outcomes.</li>
        </ol>`;
      orderPin.insertAdjacentElement('afterend', workflowPin);
    }
    workflowPin.hidden = section !== 'data';
  }
})();
