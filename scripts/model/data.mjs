// Where the model's rows come from, without a key, a token or an account.
//
// Two local files, both in the repo:
//   scripts/archive/menu-history.json.gz  the menu days and dishes (menu_days,
//                                         menu_dishes), captured from D1
//   scripts/model/data/snapshot.json      the marks, votes and side scores
//                                         captured from D1 on the date it names
//
// The same shapes a D1 export gives. No live read, no credential.

import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

/** The archive's `days` map as `[{date, meals}]`. */
export function readMenu(archive = join(here, '..', 'archive', 'menu-history.json.gz')) {
  const history = JSON.parse(gunzipSync(readFileSync(archive)).toString('utf8'));
  return Object.entries(history.days).map(([date, meals]) => ({ date, meals }));
}

/** The snapshot's rows as the objects `tables()` takes. */
export function readSnapshot(file = join(here, 'data', 'snapshot.json')) {
  const snapshot = JSON.parse(readFileSync(file, 'utf8'));
  return {
    captured: snapshot.captured,
    dishRatings: (snapshot.dishRatings ?? []).map(([day, person, dish, rating]) => ({
      day,
      person,
      dish,
      rating
    })),
    sideScores: (snapshot.sideScores ?? []).map(([day, person, side, score]) => ({
      day,
      person,
      side,
      score
    })),
    votes: (snapshot.votes ?? []).map(([day, person, side]) => ({ day, person, side }))
  };
}
