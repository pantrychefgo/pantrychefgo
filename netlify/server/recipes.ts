// Recipe methods and appliance tips. Served only to people with an active trial or subscription.
export type RecipeContent = { method: string; tips: Record<string, string> };
export const RECIPE_CONTENT: Record<string, RecipeContent> = {
  "Shakshuka": {
    "method": "Soften onion, peppers and garlic. Add tinned tomatoes and simmer 10 minutes. Make wells, crack in the eggs, cover and cook until just set.",
    "tips": {}
  },
  "Spaghetti Bolognese": {
    "method": "Fry diced onion, carrot and garlic. Brown the mince, add tomatoes and simmer 30 minutes. Serve over cooked spaghetti.",
    "tips": {
      "slowcooker": "Slow cooker: brown the mince and veg first, then cook on low for 6–8 hours."
    }
  },
  "Chicken & Veg Stir-fry": {
    "method": "Stir-fry sliced chicken until golden. Add garlic, ginger and veg for 3 minutes, toss in cooked noodles and soy sauce.",
    "tips": {}
  },
  "Chickpea & Spinach Curry": {
    "method": "Fry onion with curry paste, add chickpeas and coconut milk and simmer 15 minutes. Stir in spinach and serve with rice.",
    "tips": {
      "slowcooker": "Slow cooker: cook everything except the spinach on low for 4–5 hours, then stir the spinach through.",
      "microwave": "Microwave rice: use a microwave rice cooker or a pouch to save a pan."
    }
  },
  "Cheesy Leek & Potato Bake": {
    "method": "Layer thin potato slices with softened leeks and garlic, pour over cream, top with cheddar and bake at 190°C for 45 minutes.",
    "tips": {
      "airfryer": "Air fryer: use a small dish, covered with foil for the first 20 minutes, at 160°C for 30–35 minutes."
    }
  },
  "Breakfast Hash": {
    "method": "Fry diced par-boiled potatoes until crisp with chopped sausages and bacon. Warm the beans and top with fried eggs.",
    "tips": {}
  },
  "Chilli con Carne": {
    "method": "Brown mince with onion, pepper and chilli. Add tomatoes and beans, simmer 30 minutes. Serve with rice.",
    "tips": {
      "slowcooker": "Slow cooker: brown the mince, add everything except the rice and cook on low for 6–8 hours."
    }
  },
  "Mushroom Risotto": {
    "method": "Soften onion and garlic in butter, add mushrooms then rice. Add hot stock a ladle at a time, stirring, for 20 minutes. Finish with parmesan.",
    "tips": {}
  },
  "Lemon Garlic Salmon": {
    "method": "Roast salmon with garlic butter and lemon at 200°C for 12 minutes. Serve with boiled potatoes and steamed broccoli.",
    "tips": {
      "airfryer": "Air fryer: cook the salmon at 180°C for 8–10 minutes.",
      "microwave": "Microwave: steam the broccoli in a covered bowl with a splash of water for 3 minutes."
    }
  },
  "Red Lentil Soup": {
    "method": "Soften onion and carrot, add lentils, tomatoes and stock. Simmer 25 minutes, blend and serve with crusty bread.",
    "tips": {
      "!blender": "No blender? Mash with a potato masher or leave it chunky.",
      "slowcooker": "Slow cooker: everything in on low for 6 hours."
    }
  },
  "Classic Carbonara": {
    "method": "Crisp the bacon with garlic. Toss hot pasta off the heat with beaten eggs, parmesan and a splash of pasta water until silky.",
    "tips": {
      "kettle": "Kettle: boil the pasta water in the kettle first to save time."
    }
  },
  "Chorizo & Pea Pasta": {
    "method": "Fry sliced chorizo, add peas and cream and bubble 3 minutes. Toss through pasta with parmesan.",
    "tips": {
      "kettle": "Kettle: boil the pasta water in the kettle first to save time."
    }
  },
  "Egg Fried Rice": {
    "method": "Scramble eggs in a hot wok, add cold cooked rice and peas. Stir-fry 5 minutes, season with soy and spring onions.",
    "tips": {}
  },
  "Pancakes": {
    "method": "Whisk flour, eggs and milk into a thin batter. Cook in a buttered pan and serve with lemon and sugar.",
    "tips": {}
  },
  "Cheese & Tomato Toastie": {
    "method": "Butter the outside of two slices, fill with cheddar and sliced tomato and toast in a pan until golden and melted.",
    "tips": {
      "airfryer": "Air fryer: 180°C for 6–8 minutes, turning halfway. Weigh it down with a rack to keep it closed."
    }
  },
  "Bean & Cheese Quesadillas": {
    "method": "Fill wraps with mashed beans, peppers, spring onion and cheese. Fold and dry-fry for 2 minutes each side.",
    "tips": {
      "airfryer": "Air fryer: 180°C for 5–6 minutes, turning halfway."
    }
  },
  "Garlic Bread": {
    "method": "Mash crushed garlic into soft butter, spread thickly on sliced bread and bake at 200°C for 8–10 minutes until golden.",
    "tips": {
      "airfryer": "Air fryer: 180°C for 4–5 minutes.",
      "grill": "Grill: 2–3 minutes until bubbling, watching closely."
    }
  },
  "Tomato Bruschetta": {
    "method": "Toast thick slices of bread, rub with a cut garlic clove and top with chopped tomatoes, olive oil, salt and pepper.",
    "tips": {}
  },
  "Garlic Mushrooms on Toast": {
    "method": "Fry sliced mushrooms in butter until golden, add garlic for a minute, season well and pile onto hot buttered toast.",
    "tips": {
      "airfryer": "Air fryer: toss the mushrooms in garlic butter and cook at 190°C for 8 minutes, shaking halfway."
    }
  },
  "Quick Tomato Soup": {
    "method": "Soften a chopped onion in oil, add tinned tomatoes and 300ml stock. Simmer 15 minutes, then blend until smooth.",
    "tips": {
      "!blender": "No blender? Push it through a sieve or enjoy it chunky."
    }
  },
  "Leek & Potato Soup": {
    "method": "Sweat sliced leeks in oil, add diced potatoes and 1 litre of stock. Simmer 20 minutes until soft and blend.",
    "tips": {
      "!blender": "No blender? Mash with a potato masher for a rustic soup.",
      "slowcooker": "Slow cooker: cook on low for 6 hours, then blend."
    }
  },
  "Pea Soup": {
    "method": "Soften onion, add frozen peas and 500ml stock. Simmer 5 minutes, blend and season with plenty of black pepper.",
    "tips": {
      "kettle": "Kettle: make the stock with boiling water from the kettle."
    }
  },
  "Prawn Cocktail": {
    "method": "Mix mayonnaise with a little ketchup to make Marie Rose sauce. Spoon over prawns on shredded lettuce.",
    "tips": {}
  },
  "Hummus & Toast": {
    "method": "Blend drained chickpeas with garlic, lemon juice, olive oil and a splash of water until smooth. Serve with toast fingers.",
    "tips": {}
  },
  "Patatas Bravas": {
    "method": "Roast cubed potatoes at 220°C for 30 minutes. Meanwhile simmer tomatoes with garlic and paprika into a thick sauce to spoon over.",
    "tips": {
      "airfryer": "Air fryer: 200°C for 18–20 minutes, shaking halfway.",
      "microwave": "Microwave: simmer the sauce in a covered bowl for 4 minutes, stirring halfway."
    }
  },
  "Baked Eggs with Spinach": {
    "method": "Wilt spinach into ramekins, crack in an egg, add a spoon of cream and bake at 190°C for 10–12 minutes.",
    "tips": {
      "airfryer": "Air fryer: 160°C for 8–10 minutes in ovenproof ramekins."
    }
  },
  "Cheesy Stuffed Mushrooms": {
    "method": "Remove the stalks from large mushrooms, fill with grated cheddar and garlic and bake at 200°C for 15 minutes.",
    "tips": {
      "airfryer": "Air fryer: 180°C for 8–10 minutes."
    }
  },
  "Cheese on Toast": {
    "method": "Lightly toast bread, top with grated cheddar and grill for 2–3 minutes until bubbling.",
    "tips": {
      "airfryer": "Air fryer: 190°C for 3–4 minutes.",
      "oven": "Oven: 220°C for 6–8 minutes on a tray."
    }
  },
  "Beans on Toast": {
    "method": "Warm the beans in a pan and pour over hot buttered toast.",
    "tips": {
      "microwave": "Microwave: heat the beans in a covered bowl for 2 minutes, stirring halfway."
    }
  },
  "Boiled Egg & Soldiers": {
    "method": "Lower eggs into boiling water for 6 minutes. Serve with buttered toast cut into soldiers for dipping.",
    "tips": {
      "airfryer": "Air fryer: soft-boiled eggs at 160°C for 9–10 minutes.",
      "kettle": "Kettle: boil the kettle first to get your pan of water going faster."
    }
  },
  "Egg Mayo Sandwich": {
    "method": "Hard-boil eggs for 9 minutes, cool, then mash with mayonnaise, salt and pepper. Sandwich between slices of bread.",
    "tips": {
      "airfryer": "Air fryer: hard-boil eggs at 160°C for 14–15 minutes, then cool in cold water."
    }
  },
  "Cheese Omelette": {
    "method": "Whisk three eggs, pour into foaming butter and stir gently. When almost set, add cheddar, fold and slide out.",
    "tips": {}
  },
  "Jacket Potato, Beans & Cheese": {
    "method": "Prick a large potato and microwave 8–10 minutes until soft (or bake 1 hour at 200°C). Split and top with hot beans and cheese.",
    "tips": {
      "airfryer": "Air fryer: rub with oil and salt and cook at 200°C for 40–45 minutes for a crispy skin.",
      "microwave": "Microwave the beans in a covered bowl for 2 minutes."
    }
  },
  "Eggy Bread": {
    "method": "Whisk eggs with a splash of milk, soak slices of bread and fry in butter until golden. Dust with sugar or cinnamon.",
    "tips": {}
  }
};
