import { useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import type { StyleView } from '../api/types.js';
import { ErrorNote, Loading, ProductCard } from '../components/ui.js';
import { categoryName } from '../lib/format.js';
import { useStore } from '../state/store.js';

function useStyles() {
  const { api, signedIn } = useStore();
  // Prices depend on the session (member price, AC-05), so the session is part of the key.
  return useQuery({ queryKey: ['styles', signedIn], queryFn: () => api.styles() });
}

/** PIM style gender: men, women, unisex, na. Unisex styles show under both. */
const GENDER: Record<string, string[]> = {
  men: ['men', 'unisex'],
  women: ['women', 'unisex'],
};

/** `all`, `men`, `women`, or a PIM category code. */
function filterStyles(styles: StyleView[], category: string): StyleView[] {
  const c = category.toLowerCase();
  if (c === 'all') return styles;
  const genders = GENDER[c];
  if (genders) return styles.filter((s) => genders.includes(s.gender.toLowerCase()));
  return styles.filter((s) => s.category.toLowerCase() === c);
}

function titleOf(category: string): string {
  const c = category.toLowerCase();
  if (c === 'all') return 'Shop all';
  if (c === 'men') return 'Men';
  if (c === 'women') return 'Women';
  return categoryName(category);
}

export function HomePage() {
  const styles = useStyles();
  const categories = [...new Set((styles.data ?? []).map((s) => s.category))].sort();
  return (
    <>
      <section className="hero">
        <div className="hero-copy">
          <span className="eyebrow">New drop</span>
          <h1>Move in comfort. Live in it.</h1>
          <p>Performance fabrics, considered fits and Comfort Tech in every piece.</p>
          <Link to="/shop/$category" params={{ category: 'all' }} className="btn btn-light">
            Shop the drop
          </Link>
        </div>
      </section>
      {categories.length > 0 && (
        <nav className="chips" aria-label="Categories">
          {categories.map((c) => (
            <Link key={c} to="/shop/$category" params={{ category: c.toLowerCase() }} className="chip">
              {categoryName(c)}
            </Link>
          ))}
        </nav>
      )}
      <section className="section">
        <div className="section-head">
          <h2>Latest arrivals</h2>
          <Link to="/shop/$category" params={{ category: 'all' }}>
            View all
          </Link>
        </div>
        {styles.isPending ? (
          <Loading what="Loading the collection" />
        ) : (
          <>
            <ErrorNote error={styles.error} />
            <div className="grid">
              {(styles.data ?? []).slice(0, 8).map((s) => (
                <ProductCard key={s.styleCode} style={s} />
              ))}
            </div>
          </>
        )}
      </section>
    </>
  );
}

export function CategoryPage() {
  const { category } = useParams({ from: '/shop/$category' });
  const styles = useStyles();
  const list = filterStyles(styles.data ?? [], category);
  return (
    <section className="section">
      <div className="section-head">
        <h1>{titleOf(category)}</h1>
        {!styles.isPending && <span className="muted">{list.length} styles</span>}
      </div>
      {styles.isPending ? (
        <Loading />
      ) : (
        <>
          <ErrorNote error={styles.error} />
          {list.length === 0 && !styles.error && (
            <p className="muted">Nothing here yet. New drops land soon.</p>
          )}
          <div className="grid">
            {list.map((s) => (
              <ProductCard key={s.styleCode} style={s} />
            ))}
          </div>
        </>
      )}
    </section>
  );
}
