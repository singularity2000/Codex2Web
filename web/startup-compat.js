// Older WebKit needs a fallback for moving the startup loader out of #root.
if (typeof Element.prototype.moveBefore !== 'function') {
  Object.defineProperty(Element.prototype, 'moveBefore', {
    configurable: true, writable: true,
    value: function moveBefore(node, reference) {
      this.insertBefore(node, reference);
    }
  });
}
