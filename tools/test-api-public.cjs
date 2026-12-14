/**
 * Tests du transport public (connexion et réveil Render).
 *
 * Exécution : node tools/test-api-public.cjs
 * Aucune dépendance : fetch, localStorage et le délai sont simulés.
 */

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');

const SCRIPT = path.resolve(__dirname, '../assets/js/enviro-api.js');

function localStorageFactice() {
  const valeurs = new Map();
  return {
    getItem: (cle) => (valeurs.has(cle) ? valeurs.get(cle) : null),
    setItem: (cle, valeur) => valeurs.set(cle, String(valeur)),
    removeItem: (cle) => valeurs.delete(cle),
    _dump: () => Object.fromEntries(valeurs),
  };
}

function reponse(status, corps, type = 'application/json') {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: () => type },
    text: () => Promise.resolve(corps),
    json: () => Promise.resolve(JSON.parse(corps || '{}')),
  };
}

function chargerFetch(scenarios) {
  const appels = [];
  let index = 0;
  const fetch = (url, options) => {
    appels.push({ url, options });
    const scenario = scenarios[Math.min(index, scenarios.length - 1)];
    index += 1;
    return scenario instanceof Error ? Promise.reject(scenario) : Promise.resolve(scenario);
  };
  const stockage = localStorageFactice();
  const window = {
    fetch,
    localStorage: stockage,
    location: { replace: () => {} },
    setTimeout: (fn) => { fn(); return 1; },
  };
  const contexte = vm.createContext({
    window,
    fetch,
    localStorage: stockage,
    Promise,
    JSON,
    Object,
    console,
  });
  vm.runInContext(fs.readFileSync(SCRIPT, 'utf8'), contexte);
  return { api: window.EnviroAPI, appels, stockage };
}

async function principal() {
  console.log('\n  TRANSPORT PUBLIC — connexion multi-navigateur\n');

  {
    const { api, appels } = chargerFetch([
      reponse(503, '<h1>Service Unavailable</h1>', 'text/html'),
      reponse(200, '{"accessToken":"ok"}'),
    ]);
    const resultat = await api.appelPublic('/api/auth/login', {
      method: 'POST', body: { identifiant: 'x', mot_de_passe: 'y' },
    });
    assert.equal(resultat.ok, true);
    assert.equal(resultat.data.accessToken, 'ok');
    assert.equal(appels.length, 2, 'un 503 Render doit être retenté');
    console.log('  ok   une page HTML 503 est relue puis retentée');
  }

  {
    const { api, appels } = chargerFetch([
      new TypeError('connexion interrompue'),
      new TypeError('connexion interrompue'),
      reponse(200, '{"status":"ok"}'),
    ]);
    const resultat = await api.appelPublic('/api/health');
    assert.equal(resultat.ok, true);
    assert.equal(appels.length, 3, 'une rupture réseau transitoire doit être retentée');
    assert.equal(Object.keys(appels[0].options.headers).length, 0,
      'le réveil GET doit rester une requête CORS simple');
    console.log('  ok   deux ruptures réseau transitoires sont absorbées');
  }

  {
    const { api, appels } = chargerFetch([reponse(401, '{"message":"Refusé"}')]);
    const resultat = await api.appelPublic('/api/auth/login', {
      method: 'POST', body: { identifiant: 'x', mot_de_passe: 'faux' },
    });
    assert.equal(resultat.status, 401);
    assert.equal(resultat.data.message, 'Refusé');
    assert.equal(appels.length, 1, 'une erreur métier ne doit jamais être retentée');
    console.log('  ok   un 401 reste une réponse métier, sans rejeu');
  }

  {
    const { api, appels } = chargerFetch([reponse(401, '{"message":"Refusé"}')]);
    await api.appelPublic('/api/auth/login', {
      method: 'POST',
      body: { identifiant: 'nom+test', mot_de_passe: 'mot de passe' },
      formulaire: true,
    });
    assert.equal(appels.length, 1);
    assert.equal(
      appels[0].options.headers['Content-Type'],
      'application/x-www-form-urlencoded'
    );
    assert.equal(
      appels[0].options.body,
      'identifiant=nom%2Btest&mot_de_passe=mot%20de%20passe'
    );
    assert.equal('cache' in appels[0].options, false,
      'les anciens fetch ne doivent recevoir aucune option cache non essentielle');
    console.log('  ok   le login Smart TV évite entièrement le preflight CORS');
  }

  {
    const correspondances = {
      administrateur: 'admAccessToken',
      gestionnaire: 'gestAccessToken',
      superviseur: 'supAccessToken',
      collecteur: 'colAccessToken',
    };
    for (const [role, cleAttendue] of Object.entries(correspondances)) {
      const { api, stockage } = chargerFetch([reponse(200, '{}')]);
      api.Session.enregistrer({
        accessToken: `token-${role}`,
        refreshToken: `refresh-${role}`,
        user: { role },
      });
      assert.equal(stockage.getItem('ec.accessToken'), `token-${role}`);
      assert.equal(stockage.getItem(cleAttendue), `token-${role}`,
        `la clé historique ${cleAttendue} doit être amorcée`);
      const clesEtrangeres = Object.values(correspondances).filter((cle) => cle !== cleAttendue);
      for (const cle of clesEtrangeres) {
        assert.equal(stockage.getItem(cle), null, `la clé étrangère ${cle} ne doit pas être créée`);
      }
    }
    console.log('  ok   la session commune amorce la clé historique du rôle connecté');
  }

  {
    const { api, appels } = chargerFetch([new TypeError('CORS ou réseau')]);
    await assert.rejects(
      api.appelPublic('/api/auth/login', { method: 'POST', body: {} }),
      (err) => err && err.code === 'RESEAU_INDISPONIBLE'
    );
    assert.equal(appels.length, 3, 'le nombre de tentatives doit être borné');
    console.log('  ok   un échec permanent est borné et correctement classé');
  }

  {
    // Réveil Render : la page « Application loading » (sans CORS) échoue comme une erreur
    // réseau pendant plusieurs sondages, puis /api/health répond.
    const reveil = new TypeError('Failed to fetch');
    const { api, appels } = chargerFetch([
      reveil, reveil, reveil, reveil,
      reponse(503, '<title>Application loading</title>', 'text/html'),
      reponse(200, '{"status":"ok"}'),
    ]);
    const progression = [];
    const pret = await api.attendreServeur({ surAttente: (s) => progression.push(s) });
    assert.equal(pret, true);
    assert.equal(appels.length, 6, 'il faut sonder jusqu’au réveil');
    assert.ok(appels.every((a) => a.url.endsWith('/api/health')));
    assert.equal(progression.length, 5);
    assert.ok(progression[4] > progression[0], 'la progression doit avancer');
    console.log('  ok   attendreServeur patiente pendant le réveil de Render');
  }

  {
    const { api, appels } = chargerFetch([new TypeError('Failed to fetch')]);
    const pret = await api.attendreServeur({ delaiMaxMs: 20000 });
    assert.equal(pret, false, 'au-delà du délai, l’attente doit s’arrêter');
    assert.ok(appels.length >= 4 && appels.length <= 10, `sondages bornés (${appels.length})`);
    console.log('  ok   attendreServeur s’arrête au délai maximal');
  }

  {
    const { api } = chargerFetch([reponse(200, '{}')]);
    assert.equal(api.estReveilEnCours(503), true);
    assert.equal(api.estReveilEnCours(401), false);
    assert.equal(api.estReveilEnCours({ code: 'RESEAU_INDISPONIBLE' }), true);
    assert.equal(api.estReveilEnCours({ statut: 403 }), false);
    console.log('  ok   estReveilEnCours distingue le réveil des refus métier');
  }

  console.log('\n  9 tests du transport public passent.\n');
}

principal().catch((err) => {
  console.error(err);
  process.exit(1);
});
