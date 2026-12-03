CREATE EXTENSION IF NOT EXISTS cube;--> statement-breakpoint
CREATE FUNCTION forge_embedding_projection(input real[]) RETURNS cube
LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE AS $$
DECLARE
  projected double precision[] := array_fill(0::double precision, ARRAY[100]);
  norm_squared double precision := 0;
  vector_index integer;
  output_index integer;
  hash_value bigint;
  sign_value double precision;
BEGIN
  IF coalesce(array_length(input, 1), 0) = 0 THEN
    RETURN cube(projected);
  END IF;

  -- Stable signed feature hashing projects any provider dimension into cube's
  -- 100-dimension limit. Normalize so projected distance tracks cosine similarity.
  FOR vector_index IN array_lower(input, 1)..array_upper(input, 1) LOOP
    hash_value := mod((vector_index - array_lower(input, 1))::bigint * 2654435761 + 1013904223, 4294967296);
    output_index := mod(hash_value, 100)::integer + 1;
    sign_value := CASE WHEN (hash_value & 2147483648::bigint) <> 0 THEN -1 ELSE 1 END;
    projected[output_index] := projected[output_index] + input[vector_index] * sign_value;
  END LOOP;

  FOR output_index IN 1..100 LOOP
    norm_squared := norm_squared + projected[output_index] * projected[output_index];
  END LOOP;
  IF norm_squared > 0 THEN
    norm_squared := sqrt(norm_squared);
    FOR output_index IN 1..100 LOOP
      projected[output_index] := projected[output_index] / norm_squared;
    END LOOP;
  END IF;
  RETURN cube(projected);
END;
$$;--> statement-breakpoint
ALTER TABLE "embeddings" ADD COLUMN "search_embedding" "cube" GENERATED ALWAYS AS (forge_embedding_projection(embedding)) STORED;--> statement-breakpoint
CREATE INDEX "emb_search_cube_idx" ON "embeddings" USING gist ("search_embedding" gist_cube_ops);
