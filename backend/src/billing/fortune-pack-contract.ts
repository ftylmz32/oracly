/**
 * Store contract for the three fortune packs.
 * Prices are not stored here. The consoles own the price.
 * The catalog stays unlisted until a person confirms the products exist.
 */
import type { FortunePackIds } from './fortune-pack-catalog.js';

export const FORTUNE_PACK_CONTRACT = {
  single: { productId: 'app.oracly.fortune.single', units: 1 },
  triple: { productId: 'app.oracly.fortune.three', units: 3 },
  ten: { productId: 'app.oracly.fortune.ten', units: 10 },
} as const;

export const FORTUNE_PACK_STORE_TYPE = {
  android: 'consumable',
  ios: 'consumable',
} as const;

type StoreCopy = {
  title: string;
  appleDescription: string;
  playDescription: string;
};

export const FORTUNE_PACK_STORE_COPY: Record<keyof typeof FORTUNE_PACK_CONTRACT, StoreCopy> = {
  single: {
    title: 'Tek Fal Hakkı',
    appleDescription: '1 hak. Kahve veya el falında kullanılır.',
    playDescription:
      '1 fal hakkı. Kahve veya el falında kullanılabilir. Hak, ödemenin yapıldığı ORACLY hesabına yazılır. Mağaza onayından sonra hak açılır. Yorum tamamlanamazsa hak hesapta kalır.',
  },
  triple: {
    title: '3 Fal Hakkı',
    appleDescription: '3 hak. Kahve veya el falında kullanılır.',
    playDescription:
      '3 fal hakkı. Kahve veya el falında kullanılabilir. Hak, ödemenin yapıldığı ORACLY hesabına yazılır. Mağaza onayından sonra haklar açılır. Yorum tamamlanamazsa hak hesapta kalır.',
  },
  ten: {
    title: '10 Fal Hakkı',
    appleDescription: '10 hak. Kahve veya el falında kullanılır.',
    playDescription:
      '10 fal hakkı. Kahve veya el falında kullanılabilir. Hak, ödemenin yapıldığı ORACLY hesabına yazılır. Mağaza onayından sonra haklar açılır. Yorum tamamlanamazsa hak hesapta kalır.',
  },
};

export function contractFortunePackIds(): FortunePackIds {
  return {
    singleAndroid: FORTUNE_PACK_CONTRACT.single.productId,
    singleIos: FORTUNE_PACK_CONTRACT.single.productId,
    tripleAndroid: FORTUNE_PACK_CONTRACT.triple.productId,
    tripleIos: FORTUNE_PACK_CONTRACT.triple.productId,
    tenAndroid: FORTUNE_PACK_CONTRACT.ten.productId,
    tenIos: FORTUNE_PACK_CONTRACT.ten.productId,
  };
}
