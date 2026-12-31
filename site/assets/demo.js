const tour = document.querySelector('#demo');
const steps = [...tour.querySelectorAll('.steps button')];
const play = document.querySelector('#play');
const dialog = tour.querySelector('dialog');
const motion = matchMedia('(prefers-reduced-motion: reduce)');
let playing = !motion.matches;
let index = 0;
let timer;

function render(next) {
  clearTimeout(timer);
  index = next;
  tour.dataset.step = index;
  steps.forEach((button, n) => button.setAttribute('aria-pressed', n === index));
  for (const id of ['who', 'state', 'request']) {
    document.getElementById(id).textContent = steps[index].dataset[id];
  }
  tour.querySelector('.step').textContent = '0' + (index + 1) + ' / 04';
  play.textContent = playing ? 'Ⅱ' : '▶';
  play.setAttribute('aria-label', playing ? play.dataset.pause : play.dataset.play);
  tour.classList.toggle('running', playing && !document.hidden && !dialog.open);
  if (tour.classList.contains('running')) {
    timer = setTimeout(() => render((index + 1) % steps.length), 7500);
  }
}
play.onclick = () => { playing = !playing; render(index); };
steps.forEach((button, n) => {
  button.onclick = () => { playing = false; render(n); };
});
document.addEventListener('visibilitychange', () => render(index));
motion.onchange = () => { playing = !motion.matches; render(index); };
document.querySelector('.board').onclick = document.querySelector('#show').onclick = () => {
  const image = dialog.querySelector('img');
  image.src = image.dataset.src;
  dialog.showModal();
  render(index);
};
dialog.onclose = () => render(index);
render(0);

for (const link of document.querySelectorAll('.languages a')) {
  link.onclick = () => {
    try { localStorage.setItem('baton.lang', link.lang); } catch {}
  };
}
if (location.search === '?lang=en') {
  try { localStorage.setItem('baton.lang', 'en'); } catch {}
  history.replaceState(null, '', '/' + location.hash);
}
