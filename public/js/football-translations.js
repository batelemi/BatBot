
(function (root, factory) {
  const api = factory();

  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }

  if (root) {
    root.BATBOT_FOOTBALL_TRANSLATIONS = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  function cleanName(value) {
    return String(value || "")
      .replace(/[\u200B-\u200F\u202A-\u202E\u2060\uFEFF\u00AD]/g, "")
      .replace(/\s+/g, " ")
      .trim();
  }

  function normalizeName(value) {
    return cleanName(value)
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[’‘`]/g, "'")
      .toLowerCase()
      .trim();
  }

  // Traductions fiables de noms de clubs et de sélections.
  // Les noms non répertoriés restent inchangés.
  const aliases = {
    "fc barcelona": "FC Barcelone",
    "barcelona": "FC Barcelone",
    "barca": "FC Barcelone",
    "barça": "FC Barcelone",

    "atletico madrid": "Atlético de Madrid",
    "atletico de madrid": "Atlético de Madrid",
    "atletico madrid fc": "Atlético de Madrid",

    "sevilla fc": "Séville FC",
    "valencia cf": "Valence CF",

    "esperance tunis": "Espérance de Tunis",
    "esperance sportive de tunis": "Espérance de Tunis",
    "esperance de tunis": "Espérance de Tunis",

    "etoile du sahel": "Étoile du Sahel",
    "etoile sportive du sahel": "Étoile du Sahel",

    "sao paulo": "São Paulo",
    "universidad catolica": "Universidad Católica",
    "america de cali": "América de Cali",
    "penarol": "Peñarol",
    "velez sarsfield": "Vélez Sarsfield",
    "lanus": "Lanús",
    "bodo glimt": "Bodø/Glimt"
  };

  function translateBaseName(value) {
    const key = normalizeName(value);

    if (Object.prototype.hasOwnProperty.call(aliases, key)) {
      return aliases[key];
    }

    return cleanName(value);
  }

  function translateTeamName(value) {
    const original = cleanName(value);

    if (!original) return original;

    let base = original;
    let youthCategory = "";
    let isWomenTeam = false;

    // Reconnaissance des catégories de jeunes des clubs.
    const youthMatch = base.match(
      /\s+(?:U|Under[\s-]*)(17|19|20|21|23)$/i
    );

    if (youthMatch) {
      youthCategory = "U" + youthMatch[1];
      base = base.slice(0, youthMatch.index).trim();
    }

    // Reconnaissance des suffixes féminins explicites.
    // On ne modifie jamais les noms officiels sans suffixe.
    const womenMatch = base.match(
      /\s*(?:\(\s*)?(women(?:'s)?|female|ladies|femenino|femenina|feminin|feminine|femeni|féminin|féminine)(?:\s*\))?$/i
    );

    if (womenMatch) {
      isWomenTeam = true;
      base = base.slice(0, womenMatch.index).trim();
    }

    if (!base) return original;

    let translated = translateBaseName(base);

    if (isWomenTeam) {
      translated += " féminin";
    }

    if (youthCategory) {
      translated += " " + youthCategory;
    }

    return translated;
  }

  return Object.freeze({
    normalizeName,
    translateTeamName
  });
});
