// Service worker powłoki: trzyma na urządzeniu tylko pliki tej strony (ładowacz, manifest, ikony),
// żeby aplikacja startowała bez internetu. Kod aplikacji i dane są w IndexedDB (zapisuje je ładowacz/aplikacja).
// Po zmianie któregoś pliku podbij WERSJA – telefony pobiorą nową powłokę przy następnym uruchomieniu.
var WERSJA = 'rozliczenia-8';
var PLIKI = ['./', 'index.html', 'manifest.webmanifest', 'ikona-192.png', 'ikona-512.png', 'ikona-maskable-512.png'];

self.addEventListener('install', function (e) {
  e.waitUntil(caches.open(WERSJA).then(function (c) { return c.addAll(PLIKI); }).then(function () { return self.skipWaiting(); }));
});
self.addEventListener('activate', function (e) {
  e.waitUntil(caches.keys().then(function (k) {
    return Promise.all(k.filter(function (x) { return x !== WERSJA; }).map(function (x) { return caches.delete(x); }));
  }).then(function () { return self.clients.claim(); }));
});
// Do pamięci jako strona startowa trafia tylko ona sama – nie inny plik z tego adresu otwarty w karcie (np. README).
function startowa(adres) {
  var baza = new URL(self.registration.scope).pathname, p = new URL(adres).pathname;
  return p === baza || p === baza + 'index.html';
}

// ---------- „Udostępnij → Budżet” (share_target w manifeście, od 31.12.2026) ----------
// Plik z innej aplikacji przychodzi jako POST na „udostepnij”. Ten adres obsługuje tylko service worker – do sieci żądanie
// nie idzie nigdy, także po błędzie. Plik jest od razu szyfrowany (AES-GCM, osobny klucz na plik, owinięty kluczem publicznym
// odbioru, który zapisała aplikacja) i czeka w IndexedDB; klucz prywatny ma tylko odblokowana aplikacja. Bez klucza
// publicznego (aplikacja nieustawiona albo starsza wersja) pliku nawet nie czytamy – strona startowa pokazuje komunikat.
var ODBIOR = 'udostepnij', UDOST = 'udostepnione|';
var NAJWIECEJ_PLIKOW = 10, NAJWIEKSZY = 25 * 1048576, DOBA = 864e5;

function zBazy(tryb, f) {
  return new Promise(function (ok, blad) {
    var r = indexedDB.open('budzet', 1);
    r.onupgradeneeded = function () { r.transaction.abort(); };   // bazy jeszcze nie ma – założy ją aplikacja, nie my
    r.onerror = function () { blad(r.error); };
    r.onsuccess = function () {
      var db = r.result, t, q;
      try { t = db.transaction('kv', tryb); q = f(t.objectStore('kv')); } catch (e) { db.close(); blad(e); return; }
      t.oncomplete = function () { db.close(); ok(q && q.result); };
      t.onerror = t.onabort = function () { db.close(); blad(t.error); };
    };
  });
}
/** Czekające pliki; starsze niż 24 godziny znikają (czas jest w nazwie rekordu). */
function czekajace() {
  var od = UDOST + 'plik|', teraz = Date.now();
  return zBazy('readonly', function (s) { return s.getAllKeys(IDBKeyRange.bound(od, od + '\uffff')); }).then(function (k) {
    var stare = k.filter(function (x) { return !(teraz - Number(x.split('|')[2]) < DOBA); });
    if (!stare.length) return k;
    return zBazy('readwrite', function (s) { stare.forEach(function (x) { s.delete(x); }); }).then(function () {
      return k.filter(function (x) { return stare.indexOf(x) === -1; });
    });
  });
}
/** Rekord jak w aplikacji (Blokada.html, rdzeń „spakuj” + „zaszyfruj”): nazwa, typ i treść razem; nazwa rekordu w danych dodatkowych. */
function zaszyfrujPlik(plik, odbiorca, nazwaRekordu) {
  var S = crypto.subtle, iv = crypto.getRandomValues(new Uint8Array(12)), klucz;
  return S.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt']).then(function (k) {
    klucz = k;
    return plik.arrayBuffer();
  }).then(function (a) {
    var json = new TextEncoder().encode(JSON.stringify({
      v: { nazwa: String(plik.name || '').slice(0, 200), typ: String(plik.type || '').slice(0, 100), dane: { __blok: 'u', i: 0 } }, d: [a.byteLength] }));
    var b = new Uint8Array(4 + json.length + a.byteLength);
    new DataView(b.buffer).setUint32(0, json.length);
    b.set(json, 4); b.set(new Uint8Array(a), 4 + json.length);
    return Promise.all([S.encrypt({ name: 'AES-GCM', iv: iv, additionalData: new TextEncoder().encode(nazwaRekordu) }, klucz, b),
      S.wrapKey('raw', klucz, odbiorca.klucz, { name: 'RSA-OAEP' })]);
  }).then(function (w) { return { szyfr: 1, iv: iv, dane: w[0], klucz: w[1], odbiorca: odbiorca.id }; });
}
function naStart(wynik, pominiete) {
  return Response.redirect(self.registration.scope + '?udostepnione=' + wynik + (pominiete ? '&pominiete=' + pominiete : ''), 303);
}
function odbierz(req) {
  var odbiorca, wolne;
  return zBazy('readonly', function (s) { return s.get(UDOST + 'odbiorca'); }).catch(function () { return null; }).then(function (o) {
    if (!o || !o.klucz || !o.id) return naStart('bezklucza');
    odbiorca = o;
    return czekajace().then(function (k) {
      wolne = NAJWIECEJ_PLIKOW - k.length;
      return req.formData();
    }).then(function (f) {
      var pliki = f.getAll('pliki').filter(function (x) { return x && typeof x === 'object' && x.size; });
      if (!pliki.length) return naStart('pusto');
      if (wolne <= 0) return naStart('pelno');
      var dobre = pliki.filter(function (x) { return x.size <= NAJWIEKSZY; }).slice(0, wolne);
      if (!dobre.length) return naStart('duzy');
      var teraz = Date.now(), zapisane = 0;
      return dobre.reduce(function (p, plik, i) {             // po kolei – w pamięci najwyżej jeden plik naraz
        return p.then(function () {
          var nazwa = UDOST + 'plik|' + teraz + '|' + ('0' + i).slice(-2) + '|' + crypto.randomUUID();
          return zaszyfrujPlik(plik, odbiorca, nazwa).then(function (rek) {
            return zBazy('readwrite', function (s) { s.put(rek, nazwa); });
          }).then(function () { zapisane++; }, function () { /* np. brak miejsca – policzony jako pominięty */ });
        });
      }, Promise.resolve()).then(function () { return zapisane ? naStart('ok', pliki.length - zapisane) : naStart('zapis'); });
    });
  }).catch(function () { return naStart('zapis'); });
}

self.addEventListener('fetch', function (e) {
  var req = e.request, adresZadania = new URL(req.url);
  if (req.method === 'POST' && adresZadania.origin === self.location.origin &&
      adresZadania.pathname === new URL(self.registration.scope).pathname + ODBIOR) {
    // Tylko udostępnienie z systemu: zwykłe otwarcie strony, nie ramka i nie formularz, który przyznaje się do obcej strony.
    var obcy = req.referrer && /^https?:/.test(req.referrer) && new URL(req.referrer).origin !== self.location.origin;
    e.respondWith(req.mode === 'navigate' && req.destination === 'document' && !obcy ? odbierz(req) : new Response('', { status: 403 }));
    return;
  }
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;   // Google (most) – bez zmian
  if (req.mode === 'navigate') {
    // Strona: z sieci (nowa powłoka), a bez sieci albo przy wolnej sieci (4 s) – z pamięci.
    e.respondWith(new Promise(function (ok) {
      var gotowe = false;
      var zPamieci = function () { if (!gotowe) { gotowe = true; caches.match('index.html').then(function (r) { ok(r || Response.error()); }); } };
      var t = setTimeout(zPamieci, 4000);
      fetch(req).then(function (r) {
        clearTimeout(t);
        if (r.ok && startowa(req.url)) { var c = r.clone(); caches.open(WERSJA).then(function (x) { x.put('index.html', c); }); }
        if (!gotowe) { gotowe = true; ok(r); }
      }, function () { clearTimeout(t); zPamieci(); });
    }));
    return;
  }
  e.respondWith(caches.match(req).then(function (r) { return r || fetch(req); }));
});
