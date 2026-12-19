function sectionPages(group) {
  return Array.from(document.querySelectorAll('.nav-group[data-group="' + group + '"] [data-page]'), link => link.dataset.page);
}
const editionSections = [
  { key: 'edition.domain', pages: ['city', 'city-new', 'dashboard', 'locations', 'factions'] },
  { key: 'edition.people', pages: ['characters', 'graph', 'property'] },
  { key: 'edition.sessions', pages: ['session', 'chronicle', ...sectionPages('play').filter(page => page !== 'session')] },
  { key: 'edition.resources', pages: sectionPages('library').filter(page => !['property', 'search'].includes(page)) },
  { key: 'edition.tools', pages: ['search', ...sectionPages('settings')] }
];

const editionControls = [
  ['.city-switch', 'edition-city-slot'],
  ['.sidebar-footer', 'edition-tools-slot']
].map(([selector, slot]) => {
  const control = document.querySelector(selector);
  const anchor = document.createComment(selector);
  control.before(anchor);
  return { control, anchor, slot: document.getElementById(slot) };
});

function editionLink(key, page) {
  const button = document.createElement('button');
  button.type = 'button';
  button.dataset.i18n = key;
  button.textContent = t(key);
  button.onclick = () => {
    if (page === 'city' && CITY) openCityDetail(CITY);
    else navigate(page === 'city' ? 'city-new' : page);
  };
  return button;
}

for (const section of editionSections) {
  section.button = editionLink(section.key, section.pages[0]);
  document.getElementById('edition-sections').append(section.button);
  section.row = document.createElement('div');
  for (const page of section.pages) {
    const key = page === 'city' ? 'edition.cityCard' : document.querySelector('.nav-item[data-page="' + page + '"]').dataset.i18nTitle;
    const button = editionLink(key, page);
    button.dataset.destination = page;
    section.row.append(button);
  }
  document.getElementById('edition-context').append(section.row);
}

function syncEditionWorkspace(page) {
  const enabled = document.documentElement.dataset.theme === 'edition';
  for (const {control, anchor, slot} of editionControls) {
    if (enabled && control.parentNode !== slot) slot.append(control);
    if (!enabled && control.parentNode === slot) anchor.after(control);
  }
  if (!enabled) return;
  const current = page === 'module' ? 'modules' : page;
  for (const section of editionSections) {
    const active = section.pages.includes(current);
    section.row.hidden = !active;
    if (active) section.button.setAttribute('aria-current', 'true');
    else section.button.removeAttribute('aria-current');
    for (const button of section.row.children) {
      if (button.dataset.destination === current) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
    }
  }
}
syncEditionWorkspace(document.querySelector('.page.active').id.slice(5));
document.getElementById('btn-city-add').addEventListener('click', () => {
  if (document.documentElement.dataset.theme === 'edition') {
    document.getElementById('city-create-spoiler').open = true;
  }
});
