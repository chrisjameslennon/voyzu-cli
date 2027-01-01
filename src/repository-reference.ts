export const DEFAULT_REPOSITORY = 'https://github.com/chrisjameslennon/voyzu-applications';

export function repositoryReference(value: string) {
  return /^https?:\/\//i.test(value) ? value : `${DEFAULT_REPOSITORY}:${value}`;
}
