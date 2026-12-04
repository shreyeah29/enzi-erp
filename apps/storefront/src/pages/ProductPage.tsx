import { useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useState } from 'react';
import type { SizeOption } from '../api/types.js';
import { ErrorNote, Loading, Price, ProductVisual } from '../components/ui.js';
import { categoryName, swatch } from '../lib/format.js';
import { useAddToCart, useStore } from '../state/store.js';

/**
 * Sold out when the buffered online availability is 0 (AC-34: the API already subtracts the safety buffer), or when
 * the SKU has no price in force.
 */
export const isSoldOut = (s: SizeOption) => s.available <= 0 || !s.inStock;

/** UI-28 Storefront product page: colourway and size selection with availability, member price. */
export function ProductPage() {
  const { code } = useParams({ from: '/p/$code' });
  const { api, signedIn } = useStore();
  const style = useQuery({ queryKey: ['style', code, signedIn], queryFn: () => api.style(code) });
  const add = useAddToCart();
  const [colourId, setColourId] = useState<string | null>(null);
  const [skuId, setSkuId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [added, setAdded] = useState(false);

  if (style.isPending) return <Loading />;
  if (style.error || !style.data)
    return (
      <section className="section">
        <ErrorNote error={style.error ?? new Error('Product not found')} />
        <Link to="/shop/$category" params={{ category: 'all' }}>
          Back to the shop
        </Link>
      </section>
    );

  const s = style.data;
  const colour = s.colourways.find((c) => c.styleColourId === colourId) ?? s.colourways[0];
  const sizes = colour?.sizes ?? [];
  const selected = sizes.find((z) => z.skuId === skuId) ?? null;
  const colourSoldOut = sizes.length > 0 && sizes.every(isSoldOut);
  const shown = selected ?? sizes.find((z) => !isSoldOut(z)) ?? sizes[0];

  const onAdd = async () => {
    if (!selected) return;
    setBusy(true);
    setError(null);
    setAdded(false);
    try {
      await add(selected.skuId);
      setAdded(true);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <article className="product">
      <ProductVisual name={s.name} colour={colour?.colourName ?? ''} large />
      <div className="product-info">
        <span className="eyebrow">{categoryName(s.category)}</span>
        <h1>{s.name}</h1>
        <div className="product-price">
          {shown && <Price price={shown.price} mrp={shown.mrp} />}
          {s.memberPriced && <span className="badge">Member price</span>}
        </div>
        {s.comfortTech.length > 0 && (
          <ul className="tech" aria-label="Comfort Tech">
            {s.comfortTech.map((t) => (
              <li key={t.code} className="badge badge-outline">
                {t.name}
              </li>
            ))}
          </ul>
        )}

        <fieldset className="picker">
          <legend>
            Colour: <strong>{colour?.colourName}</strong>
          </legend>
          <div className="swatches">
            {s.colourways.map((c) => (
              <button
                key={c.styleColourId}
                type="button"
                className={c.styleColourId === colour?.styleColourId ? 'swatch selected' : 'swatch'}
                style={{ background: swatch(c.colourName) }}
                aria-label={c.colourName}
                aria-pressed={c.styleColourId === colour?.styleColourId}
                onClick={() => {
                  setColourId(c.styleColourId);
                  setSkuId(null);
                  setAdded(false);
                }}
              />
            ))}
          </div>
        </fieldset>

        <fieldset className="picker">
          <legend>Size</legend>
          <div className="sizes">
            {sizes.map((z) => {
              const out = isSoldOut(z);
              return (
                <button
                  key={z.skuId}
                  type="button"
                  className={z.skuId === skuId ? 'size selected' : 'size'}
                  disabled={out}
                  aria-pressed={z.skuId === skuId}
                  aria-label={out ? `${z.sizeCode}, sold out` : z.sizeCode}
                  onClick={() => {
                    setSkuId(z.skuId);
                    setAdded(false);
                  }}
                >
                  {z.sizeCode}
                  {out && <small>Sold out</small>}
                </button>
              );
            })}
          </div>
          {selected && !isSoldOut(selected) && selected.available <= 3 && (
            <p className="hint">Only {selected.available} left</p>
          )}
        </fieldset>

        {colourSoldOut ? (
          <button className="btn btn-block" type="button" disabled>
            Sold out
          </button>
        ) : (
          <button
            className="btn btn-block"
            type="button"
            disabled={!selected || isSoldOut(selected) || busy}
            onClick={() => void onAdd()}
          >
            {busy ? 'Adding…' : selected ? 'Add to bag' : 'Select a size'}
          </button>
        )}
        <ErrorNote error={error} />
        {added && (
          <p className="success" role="status">
            Added to your bag. <Link to="/cart">View bag</Link>
          </p>
        )}
        {s.description && <p className="description">{s.description}</p>}
      </div>
    </article>
  );
}
