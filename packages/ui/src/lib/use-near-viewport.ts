import * as React from 'react'

/**
 * True once the element has come within `rootMargin` of the viewport. Latches: it never goes back
 * to false, so content that was loaded stays loaded. Without IntersectionObserver (old webviews,
 * test environments) it reports true immediately, i.e. load eagerly.
 *
 * Returns a callback ref, so an element that mounts later (a block that first renders as a
 * fallback while its source is still streaming) is still observed.
 */
export function useNearViewport<T extends Element>(rootMargin = '600px'): [(node: T | null) => void, boolean] {
  const [element, setElement] = React.useState<T | null>(null)
  const [near, setNear] = React.useState(() => typeof IntersectionObserver === 'undefined')

  React.useEffect(() => {
    if (near || !element) return
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setNear(true)
          observer.disconnect()
        }
      },
      { rootMargin },
    )
    observer.observe(element)
    return () => observer.disconnect()
  }, [near, element, rootMargin])

  return [setElement, near]
}
