export const homeIntroduction = [
  "I’m a software engineer based in Mumbai. I’ve spent the last decade building products and leading engineering teams, and somewhere along the way, I became just as interested in how we build software as in the software itself.",
  "I have a habit of getting curious about how something works and going considerably deeper than I originally intended. That’s taken me from building mobile apps to reverse engineering messaging protocols, taking apart browsers and working on embedded databases.",
  "These days, I’m building software factories and harnesses for AI agents, with a particular focus on modernising complex enterprise software. I’m interested in how we carry decades of engineering rigour into a world where machines write increasingly large parts of our software.",
  "I write here about what I’m building, what I’m learning and the occasional rabbit hole.",
] as const;

export const projectEditorial = {
  "f0rr0.dev": {
    bucket: "Open source" as const,
    description: "Source for this site and its public engineering log.",
  },
  oliphaunt: {
    bucket: "Open source" as const,
    description: "Embedded PostgreSQL tooling for applications and tests.",
  },
  "pg-browser-proxy": {
    bucket: "Open source" as const,
    description:
      "Connect desktop database clients to PostgreSQL running in a browser.",
  },
  "react-native-rating": {
    bucket: "Open source" as const,
    description:
      "React Native rating component built with Animated and the native driver.",
  },
} as const;
