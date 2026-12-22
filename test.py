from src.cloudops_sentinel.config import get_settings

settings = get_settings()

print(settings.gemini_embedding_model)
print(settings.embedding_dimensions)
print(settings.database_path)
print(settings.database_file) #absolute databse path, property decorator makes it normal callable function