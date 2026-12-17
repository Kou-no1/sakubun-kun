/**
 * オフライン用の sw.js を登録する。使えない端末では何もしない（通信があれば、ふつうに動く）。
 * 手元での開発中は、古いファイルが表示され続けるのを防ぐため登録しない。
 * 手元で試すときは、URLの後ろに ?offline-test を付ける。
 */
const wanted = location.protocol === 'https:' || new URLSearchParams(location.search).has('offline-test');

if (wanted && 'serviceWorker' in navigator) {
  const register = () => navigator.serviceWorker
    .register(new URL('../sw.js', import.meta.url), { updateViaCache: 'none' })
    .catch(() => {});
  if (document.readyState === 'complete') register();
  else window.addEventListener('load', register, { once: true });
}
