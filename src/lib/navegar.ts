/** Volta ao topo da página na hora (sem animação, para não aparecer a rolagem ao abrir outra tela). */
export function irParaTopo() {
  window.scrollTo({ top: 0, left: 0, behavior: 'auto' });
  document.documentElement.scrollTop = 0;
  document.body.scrollTop = 0;
}
