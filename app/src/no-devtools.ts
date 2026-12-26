// Stands in for `@openuidev/devtools` (the alias in vite.config.ts). In development the
// chat UI's `@openuidev/react-lang` mounts that package's widget, which imports its
// code from cdn.jsdelivr.net, unpinned. The page's policy refuses the script anyway;
// this keeps the page from asking, so the browser's console shows only real errors.
export const OpenUIDevtools = () => null;
