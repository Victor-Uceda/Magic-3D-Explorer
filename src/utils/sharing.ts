import { deflateSync, inflateSync, strToU8, strFromU8 } from 'fflate';
import type { Card } from '../types/card';
import type { DeckItem } from '../pages/DeckBuilderPage';

/**
 * Esquema V1 Legado (para retrocompatibilidad con enlaces ya compartidos)
 */
interface LegacyCompactSharedDeck {
  n: string; // name
  f: string; // format
  c: Array<{
    id?: string;
    n: string; // card name
    m?: string; // mana cost
    t?: string; // type line
    s?: string; // set code
    cn?: string; // collector number
    img?: string; // image normal uri
    q: number; // quantity
    p?: string | null; // price USD
    r?: string; // rarity
  }>;
}

/**
 * Esquema V2 Ultra-Compacto con Compresión Deflate
 * Tupla por carta:
 * [0: name, 1: setCode, 2: collectorNumber, 3: quantity, 4: manaCost, 5: typeLine, 6: priceUsd, 7: rarityInitial, 8: id, 9?: customImgUrl]
 */
type CompactCardTuple = [
  string, // 0: nombre de carta
  string, // 1: setCode
  string, // 2: collectorNumber
  number, // 3: cantidad
  string, // 4: manaCost
  string, // 5: typeLine
  string | number, // 6: precio USD
  string, // 7: rareza (inicial: c, u, r, m, s)
  string, // 8: id Scryfall
  string? // 9: imagen personalizada (opcional, solo si no es Scryfall estándar)
];

interface CompactSharedDeckV2 {
  v: 2;
  n: string; // nombre del mazo
  f: string; // formato
  c: CompactCardTuple[];
}

/**
 * Convierte Uint8Array a Base64 seguro para URLs (sin caracteres +, / ni padding =)
 */
function uint8ToUrlBase64(u8: Uint8Array): string {
  let binary = '';
  const len = u8.length;
  const chunkSize = 8192;
  for (let i = 0; i < len; i += chunkSize) {
    const chunk = u8.subarray(i, Math.min(i + chunkSize, len));
    binary += String.fromCharCode.apply(null, chunk as unknown as number[]);
  }
  return btoa(binary)
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

/**
 * Convierte Base64 seguro para URLs de vuelta a Uint8Array
 */
function urlBase64ToUint8(base64url: string): Uint8Array {
  let base64 = base64url.replace(/-/g, '+').replace(/_/g, '/');
  while (base64.length % 4 !== 0) {
    base64 += '=';
  }
  const binary = atob(base64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Reconstruye la URL normal de imagen de Scryfall a partir del ID canónico o set/collectorNumber
 */
function getScryfallNormalImageUrl(cardId?: string, setCode?: string, collectorNumber?: string): string {
  if (cardId && cardId.length >= 2) {
    return `https://cards.scryfall.io/normal/front/${cardId[0]}/${cardId[1]}/${cardId}.jpg`;
  }
  if (setCode && collectorNumber) {
    return `https://api.scryfall.com/cards/${encodeURIComponent(setCode)}/${encodeURIComponent(collectorNumber)}?format=image&version=normal`;
  }
  return 'https://cards.scryfall.io/normal/front/b/d/bd8fa327-dd41-4737-8f19-2cf5eb1f7cdd.jpg';
}

/**
 * Genera una URL compartible para inspeccionar cualquier carta individual en 3D
 */
export function getCardShareUrl(card: Card): string {
  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  return `${origin}/card/${encodeURIComponent(card.id)}`;
}

/**
 * Genera una URL autocontenida ultra-compacta para compartir un mazo completo en 3D
 * Utiliza compresión Deflate (nivel 9) + tuplas compactas + Base64 URL-safe, reduciendo
 * el tamaño de más de 35,000 caracteres a solo ~350 - 1,700 caracteres (reducción > 95%).
 */
export function getDeckShareUrl(deck: DeckItem): string {
  const origin = typeof window !== 'undefined' ? window.location.origin : '';

  const tuples: CompactCardTuple[] = deck.cards.map((entry) => {
    const c = entry.card;
    const cardId = c.id || '';
    const actualImg = c.imageUris?.normal || c.imageUris?.small || '';

    // Si la imagen coincide con el patrón canónico de Scryfall, no almacenamos la URL (ahorra ~85 bytes por carta)
    const isStandardScryfall = actualImg.startsWith('https://cards.scryfall.io/normal/front/') &&
      (!cardId || actualImg.includes(cardId));

    const tuple: CompactCardTuple = [
      c.name,
      c.setCode || '',
      c.collectorNumber || '',
      entry.quantity || 1,
      c.manaCost || '',
      c.typeLine || '',
      c.prices?.usd ? parseFloat(c.prices.usd) : 0,
      c.rarity ? c.rarity[0] : 'r',
      cardId,
    ];

    if (!isStandardScryfall && actualImg) {
      tuple.push(actualImg);
    }

    return tuple;
  });

  const payload: CompactSharedDeckV2 = {
    v: 2,
    n: deck.name,
    f: deck.format || 'commander',
    c: tuples,
  };

  const json = JSON.stringify(payload);
  const compressed = deflateSync(strToU8(json), { level: 9 });
  const urlSafe = uint8ToUrlBase64(compressed);

  return `${origin}/deck-3d?d=${urlSafe}`;
}

/**
 * Mapea la inicial de rareza a su tipo completo
 */
function parseRarity(r?: string): Card['rarity'] {
  if (!r) return 'rare';
  const low = r.toLowerCase();
  if (low === 'm' || low === 'mythic') return 'mythic';
  if (low === 'r' || low === 'rare') return 'rare';
  if (low === 'u' || low === 'uncommon') return 'uncommon';
  if (low === 'c' || low === 'common') return 'common';
  if (low === 's' || low === 'special') return 'special';
  if (low === 'b' || low === 'bonus') return 'bonus';
  return 'rare';
}

/**
 * Decodifica una carga útil de mazo compartido en URL (soporta tanto V2 comprimido como V1 legado)
 */
export function decodeSharedDeck(encoded: string): DeckItem | null {
  try {
    let raw = encoded;
    if (raw.includes('%')) {
      try {
        raw = decodeURIComponent(raw);
      } catch {
        // fallback
      }
    }
    raw = raw.trim();

    // -------------------------------------------------------------
    // INTENTO 1: Decodificar V2 (Compresión Deflate + URL-Safe Base64)
    // -------------------------------------------------------------
    try {
      const compressedBytes = urlBase64ToUint8(raw);
      const decompressedBytes = inflateSync(compressedBytes);
      const decompressedJson = strFromU8(decompressedBytes);
      const v2Data: CompactSharedDeckV2 = JSON.parse(decompressedJson);

      if (v2Data && v2Data.v === 2 && Array.isArray(v2Data.c)) {
        const cards = v2Data.c.map((item) => {
          const [
            name,
            setCode,
            collectorNumber,
            quantity,
            manaCost,
            typeLine,
            priceUsd,
            rarityInitial,
            id,
            customImgUrl,
          ] = item;

          const imgUrl = customImgUrl || getScryfallNormalImageUrl(id, setCode, collectorNumber);
          const cardId = id || `shared-card-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

          const card: Card = {
            id: cardId,
            name: name || 'Carta Desconocida',
            manaCost: manaCost || '',
            cmc: 0,
            typeLine: typeLine || 'Carta',
            oracleText: '',
            colors: [],
            colorIdentity: [],
            rarity: parseRarity(rarityInitial),
            setName: setCode ? setCode.toUpperCase() : 'Shared Set',
            setCode: setCode || 'mtg',
            collectorNumber: collectorNumber || '1',
            artist: 'Magic Artist',
            imageUris: {
              small: imgUrl,
              normal: imgUrl,
              large: imgUrl,
              png: imgUrl,
              artCrop: imgUrl,
              borderCrop: imgUrl,
            },
            prices: {
              usd: priceUsd ? String(priceUsd) : '0.00',
              usdFoil: null,
              eur: null,
              eurFoil: null,
            },
            legalities: {
              standard: 'legal',
              modern: 'legal',
              legacy: 'legal',
              vintage: 'legal',
              commander: 'legal',
              pioneer: 'legal',
              pauper: 'legal',
            },
            releasedAt: '2024-01-01',
          };

          return { card, quantity: quantity || 1 };
        });

        return {
          id: `shared-deck-${Date.now()}`,
          name: v2Data.n || 'Mazo Compartido',
          format: v2Data.f || 'commander',
          description: 'Mazo cargado desde enlace comprimido',
          cards,
          createdAt: Date.now(),
        };
      }
    } catch {
      // Si no era V2 o falló la descompresión, pasamos al fallback V1
    }

    // -------------------------------------------------------------
    // INTENTO 2: Decodificar V1 Legado (Base64 JSON no comprimido)
    // -------------------------------------------------------------
    const cleanBase64 = raw.replace(/ /g, '+');
    const decodedBase64 = decodeURIComponent(
      Array.prototype.map
        .call(atob(cleanBase64), (c: string) => {
          return '%' + ('00' + c.charCodeAt(0).toString(16)).slice(-2);
        })
        .join('')
    );

    const data: LegacyCompactSharedDeck = JSON.parse(decodedBase64);
    if (!data || !data.n || !Array.isArray(data.c)) return null;

    const cards = data.c.map((item) => {
      const imgUrl = item.img || getScryfallNormalImageUrl(item.id, item.s, item.cn);
      const card: Card = {
        id: item.id || `shared-card-${Date.now()}-${Math.random()}`,
        name: item.n,
        manaCost: item.m || '',
        cmc: 0,
        typeLine: item.t || 'Card',
        oracleText: '',
        colors: [],
        colorIdentity: [],
        rarity: parseRarity(item.r),
        setName: item.s ? item.s.toUpperCase() : 'Shared Deck Set',
        setCode: item.s || 'mtg',
        collectorNumber: item.cn || '1',
        artist: 'Magic Artist',
        imageUris: {
          small: imgUrl,
          normal: imgUrl,
          large: imgUrl,
          png: imgUrl,
          artCrop: imgUrl,
          borderCrop: imgUrl,
        },
        prices: {
          usd: item.p || '1.00',
          usdFoil: null,
          eur: null,
          eurFoil: null,
        },
        legalities: {
          standard: 'legal',
          modern: 'legal',
          legacy: 'legal',
          vintage: 'legal',
          commander: 'legal',
          pioneer: 'legal',
          pauper: 'legal',
        },
        releasedAt: '2024-01-01',
      };
      return { card, quantity: item.q || 1 };
    });

    return {
      id: `shared-deck-${Date.now()}`,
      name: data.n,
      format: data.f || 'commander',
      description: 'Mazo cargado desde enlace compartido (legado)',
      cards,
      createdAt: Date.now(),
    };
  } catch (err) {
    console.error('Error al decodificar el mazo compartido:', err);
    return null;
  }
}
