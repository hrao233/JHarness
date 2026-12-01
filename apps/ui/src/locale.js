export const chinese = value => value;
const english = (_, value) => value;

export function translator(language) {
  return language === 'en' ? english : chinese;
}
